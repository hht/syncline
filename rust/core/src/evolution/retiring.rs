//! What the device drops for the names a release retires: tables a space still records, columns with the indexes covering them, and the
//! rows retained for them.
//! What it should not know: which names may be declared, or what a table that returns downloads.

use crate::effects::Effects;
use crate::error::Error;
use crate::sql::{column_names, quote};
use crate::unknown_rows::clear_table;
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;

/// Drops retired tables and columns: clears unknown rows from `_syncline_unknown`; physically drops synced tables and columns (tables with `_extra`),
/// though only tables a space recorded at the last open, so it runs before spaces redeclare. Names match ignoring ASCII case, as SQLite's.
pub fn retire(db: &rusqlite::Connection, effects: &mut Effects, retired: &HashSet<String>) -> Result<(), Error> {
    for name in retired {
        let (table, column) = name
            .split_once('.')
            .map_or((name.as_str(), None), |(table, column)| (table, Some(column)));
        if column.is_none() {
            clear_table(db, name)?;
        }
        let columns = column_names(db, table)?;
        if !columns.iter().any(|column| column == "_extra") {
            continue;
        }
        match column {
            None => {
                // A table that left sync earlier may hold local-only writes since: its rows wait for an owner switch like those of any table that left sync
                let recorded: bool = db.query_row(
                    "SELECT EXISTS (SELECT 1 FROM _syncline_declared WHERE name = ? COLLATE NOCASE)",
                    [table],
                    |row| row.get(0),
                )?;
                if !recorded {
                    continue;
                }
                // Drop partially pulled shadow tables: retired tables are no longer declared, so shadow tables will never be claimed
                db.execute(&format!("DROP TABLE {}", quote(table)), [])?;
                crate::shadow_tables::drop_shadow(db, table)?;
                db.execute("DELETE FROM _syncline_columns WHERE name = ? COLLATE NOCASE", [table])?;
                db.execute("DELETE FROM _syncline_declared WHERE name = ? COLLATE NOCASE", [table])?;
            }
            Some(column) if columns.iter().any(|name| name.eq_ignore_ascii_case(column)) => drop_column(db, effects, table, column)?,
            Some(_) => {}
        }
    }
    Ok(())
}

/// Drops a retired column, with the indexes covering it first, since SQLite cannot drop an indexed column (e.g. foreign key indexes
/// Syncline created). SQLite refuses (`SQLITE_ERROR`) while something of the app's own still references the column, such as a view, a
/// trigger, a partial or expression index, or a `UNIQUE`, `CHECK`, or generated column constraint: the column then stays as it is, values untouched and no longer synced, as rows written
/// since leave it to its default, and checksums leave it out; each open tries again, so it goes once the app drops that object. Reported
/// on the first such open only: the column leaves the table's recorded columns, which a later open no longer finds it in.
/// @see <https://sqlite.org/lang_altertable.html#altertabdropcol>
fn drop_column(db: &rusqlite::Connection, effects: &mut Effects, table: &str, column: &str) -> Result<(), Error> {
    db.execute_batch("SAVEPOINT syncline_retire")?;
    let dropped = (|| {
        let indexes: Vec<String> = db
            .prepare(&format!("PRAGMA index_list({})", quote(table)))?
            .query_map([], |row| row.get("name"))?
            .collect::<rusqlite::Result<_>>()?;
        for index in indexes {
            let covers = db
                .prepare(&format!("PRAGMA index_info({})", quote(&index)))?
                .query_map([], |row| row.get::<_, Option<String>>("name"))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .iter()
                .any(|name| name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(column)));
            if covers {
                db.execute(&format!("DROP INDEX {}", quote(&index)), [])?;
            }
        }
        db.execute(&format!("ALTER TABLE {} DROP COLUMN {}", quote(table), quote(column)), [])
    })();
    match dropped {
        Ok(_) => db.execute_batch("RELEASE syncline_retire")?,
        Err(rusqlite::Error::SqliteFailure(code, message)) if code.extended_code == rusqlite::ffi::SQLITE_ERROR => {
            crate::savepoint::rollback(db, "syncline_retire")?;
            // Rolling back to the savepoint failed and rolled back the whole open: what follows would each commit alone
            if db.is_autocommit() {
                return Err(rusqlite::Error::SqliteFailure(code, message).into());
            }
            if forget_recorded(db, table, column)? {
                effects.report(format!(
                    "syncline: {table}.{column} is retired but stays in the table, no longer synced: {}; drop what references it and the next open drops the column",
                    message.unwrap_or_default()
                ));
            }
        }
        // The caller's transaction rolls back, savepoint included
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// Removes `column` from the columns recorded for `table` at the last open, returning whether it was there.
fn forget_recorded(db: &rusqlite::Connection, table: &str, column: &str) -> Result<bool, Error> {
    let recorded: Option<(String, String)> = db
        .query_row(
            "SELECT name, columns FROM _syncline_columns WHERE name = ? COLLATE NOCASE",
            [table],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    // Recorded on every open of a synced table: an unrecorded one is reported on each open
    let Some((name, columns)) = recorded else { return Ok(true) };
    let columns: Vec<String> =
        serde_json::from_str(&columns).map_err(|error| Error::Failed(format!("failed to parse recorded columns: {error}")))?;
    let kept: Vec<&String> = columns.iter().filter(|name| !name.eq_ignore_ascii_case(column)).collect();
    if kept.len() == columns.len() {
        return Ok(false);
    }
    db.execute(
        "UPDATE _syncline_columns SET columns = ? WHERE name = ?",
        params![serde_json::to_string(&kept).expect("column names serialize to JSON"), name],
    )?;
    Ok(true)
}
