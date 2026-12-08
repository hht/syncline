//! Parameters required to open a local database (shared across native mobile modules, web workers, and tests):
//! creates tables and adds missing columns from compiled declarations, switches to WAL, and opens the device.
//! Databases prepared by tests still run this step (table creation only adds missing columns and indexes to existing tables).
//! What it should not know: where database files are stored or how they are opened.

use crate::device::Options;
use crate::error::Error;
use crate::evolution::refuse_names;
use crate::recorder::Config;
use crate::rows::refuse_parents;
use crate::tables;
use rusqlite::Connection;
use serde::Deserialize;

/// Parameters provided to open the database (deserialized from compiled JSON): tables and usages, private space owner, whether to discard pending writes on owner change, and online checksum configuration (omitted means disabled, missing rowsPerDay uses default).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Opening {
    config: Config,
    owner: Option<String>,
    #[serde(default)]
    discard_pending: bool,
    checksum: Option<Checksum>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checksum {
    rows_per_day: Option<f64>,
}

impl Opening {
    /// Prepares tables and enables WAL mode on the database, producing device [`Options`]. Table creation precedes WAL mode switch:
    /// `auto_vacuum` on fresh databases must be set before creating the first table, while switching to WAL writes the file header
    /// (modifying auto-vacuum afterward requires a full VACUUM). `synchronous = FULL`: default NORMAL under WAL risks losing committed writes
    /// on sudden power loss; WAL files are truncated to 1 MiB after checkpoints instead of preserving full landing sizes.
    /// A download commits a transaction per answer of about 1 MB of rows: an 8 MiB page cache holds its dirty pages (the 2 MiB default
    /// spills them into the WAL mid-transaction), and checkpointing every 16,384 pages (64 MiB at 4 KiB pages) rather than every 1,000
    /// copies pages that later answers rewrite once instead of once per answer; measured on a cold start of about 520 MB of rows,
    /// together they cut the time spent writing them by about 40%, for about 6 MiB more memory and 60 MiB more WAL than the defaults
    /// (a 2,000 KiB cache, a checkpoint every 1,000 pages).
    /// If WAL mode is unsupported (such as OPFS without shared memory on web), SQLite falls back to rollback journal mode without error.
    ///
    /// # Errors
    ///
    /// Returns an error if table creation fails (schema mismatch or SQL execution error).
    /// @see <https://sqlite.org/pragma.html#pragma_synchronous>
    /// @see <https://sqlite.org/pragma.html#pragma_journal_size_limit>
    /// @see <https://sqlite.org/pragma.html#pragma_cache_size>
    /// @see <https://sqlite.org/pragma.html#pragma_wal_autocheckpoint>
    /// @see <https://sqlite.org/wal.html#noshm>
    pub(super) fn prepare(self, db: &Connection) -> Result<Options, Error> {
        let Opening {
            config,
            owner,
            discard_pending,
            checksum,
        } = self;
        db.execute_batch("PRAGMA synchronous = FULL")?;
        // Before creating tables, so a refused declaration leaves none behind, nor a column a corrected one would refuse
        refuse_names(&config.synced, &config.local_only, &config.retired.iter().cloned().collect())?;
        refuse_parents(&config.synced)?;
        tables::define(db, &config.synced, &config.local_only)?;
        db.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA journal_size_limit = 1048576; PRAGMA cache_size = -8192; PRAGMA wal_autocheckpoint = 16384",
        )?;
        Ok(Options {
            config,
            owner,
            discard_pending,
            checksum: checksum.map(|checksum| checksum.rows_per_day),
        })
    }
}
