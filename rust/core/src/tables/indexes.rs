//! Which indexes an integrator table gets in the device database.
//! Indexes are created as declared, plus an index on the leading column of each foreign key (cascade delete finds children from parents), skipping if already the leading column of a declared index or primary key; existing indexes match by column list (index names carry generation suffix after table recreation),
//! skipping if an index with identical columns, ascending under the BINARY collation, already exists; an index stored under a declared index's name over other columns is replaced.
//! What it should not know: how tables are created or altered.

use super::{Index, Table};
use crate::error::Error;
use crate::sql::quote;
use rusqlite::Connection;
use std::collections::HashMap;

/// An index in the database: its name and key columns.
pub struct StoredIndex {
    pub name: String,
    pub columns: Vec<IndexedColumn>,
}

/// A key column of an index in the database: its name, its collation unless BINARY, and whether it sorts descending.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct IndexedColumn {
    pub name: String,
    pub collation: Option<String>,
    pub descending: bool,
}

impl IndexedColumn {
    /// SQL indexing the column as stored, for `CREATE INDEX`.
    #[must_use]
    pub fn sql(&self) -> String {
        let collate = self
            .collation
            .as_ref()
            .map_or_else(String::new, |collation| format!(" COLLATE {}", quote(collation)));
        format!("{}{collate}{}", quote(&self.name), if self.descending { " DESC" } else { "" })
    }
}

/// Normal column-based indexes on a table in database (excluding primary key indexes, unique, partial, or expression indexes).
/// @see <https://sqlite.org/pragma.html#pragma_index_list>
/// @see <https://sqlite.org/pragma.html#pragma_index_xinfo>
///
/// # Errors
/// Returns an error if reading database fails.
pub fn indexes_on(db: &Connection, table: &str) -> rusqlite::Result<Vec<StoredIndex>> {
    let names: Vec<String> = db
        .prepare(&format!("PRAGMA index_list({})", quote(table)))?
        .query_map([], |row| {
            let plain = row.get::<_, String>("origin")? == "c" && !row.get::<_, bool>("unique")? && !row.get::<_, bool>("partial")?;
            plain.then(|| row.get("name")).transpose()
        })?
        .filter_map(Result::transpose)
        .collect::<rusqlite::Result<_>>()?;
    let mut indexes = Vec::new();
    for name in names {
        // Rows that are not keys are the rowid or primary key every index ends with; a key's column name is NULL for an expression.
        let columns: Option<Vec<IndexedColumn>> = db
            .prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key ORDER BY seqno")?
            .query_map([&name], |row| {
                let Some(column) = row.get::<_, Option<String>>("name")? else {
                    return Ok(None);
                };
                let collation: String = row.get("coll")?;
                Ok(Some(IndexedColumn {
                    name: column,
                    collation: (!collation.eq_ignore_ascii_case("BINARY")).then_some(collation),
                    descending: row.get("desc")?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .collect();
        indexes.extend(columns.map(|columns| StoredIndex { name, columns }));
    }
    Ok(indexes)
}

/// Missing indexes for a table: declared indexes, plus leading column of each foreign key (omitted if already leading column of an index or primary key: rowid tables have automatic primary key indexes; a sole INTEGER key is the rowid);
/// omitted if an index over the same columns, ascending under the BINARY collation as declared indexes are, is already in database.
pub(super) fn missing_indexes(db: &Connection, table: &Table) -> rusqlite::Result<Vec<Index>> {
    let leading: Vec<&String> = table
        .key
        .iter()
        .take(1)
        .chain(table.indexes.iter().filter_map(|index| index.columns.first()))
        .collect();
    let mut wanted = table.indexes.clone();
    for first in table.foreign_keys.iter().filter_map(|foreign_key| foreign_key.columns.first()) {
        if !leading.contains(&first) {
            wanted.push(Index {
                name: format!("{}.{first}", table.name),
                columns: vec![first.clone()],
            });
        }
    }
    let existing = indexes_on(db, &table.name)?;
    let serves = |stored: &StoredIndex, index: &Index| {
        stored.columns.len() == index.columns.len()
            && stored
                .columns
                .iter()
                .zip(&index.columns)
                .all(|(column, name)| column.name == *name && column.collation.is_none() && !column.descending)
    };
    Ok(wanted
        .into_iter()
        .filter(|index| !existing.iter().any(|stored| serves(stored, index)))
        .collect())
}

/// Strips the `#generation` suffix a full download gives the indexes it copies to a shadow table (`crate::shadow_tables`) from an index name
pub(crate) fn generation_base(name: &str) -> &str {
    match name.rfind('#') {
        Some(at) if at + 1 < name.len() && name[at + 1..].bytes().all(|byte| byte.is_ascii_digit()) => &name[..at],
        _ => name,
    }
}

/// Indexes on a table stored under the name of a declared index, ignoring ASCII case as SQLite does and any generation suffix on a name the
/// table does not declare, over other columns: the declaration changed their columns, and creating the declared index under its name requires dropping them first.
/// Collation and order are not compared: a declaration cannot change them, and a declared index over a column with its own collation takes it.
pub(super) fn replaced_indexes(db: &Connection, table: &Table) -> rusqlite::Result<Vec<String>> {
    Ok(indexes_on(db, &table.name)?
        .into_iter()
        .filter(|stored| {
            let declares = |name: &str| table.indexes.iter().any(|index| index.name.eq_ignore_ascii_case(name));
            // A stored name the table declares is the app's own, even if it ends like a generation suffix
            let base = if declares(&stored.name) {
                stored.name.as_str()
            } else {
                generation_base(&stored.name)
            };
            table
                .indexes
                .iter()
                .any(|index| index.name.eq_ignore_ascii_case(base) && stored.columns.iter().map(|column| &column.name).ne(&index.columns))
        })
        .map(|stored| stored.name)
        .collect())
}

/// Refuses two declared indexes under one name, ignoring ASCII case as SQLite does: the database holds one index per name, so the second
/// would never be created.
///
/// # Errors
/// `Error::Failed` naming the second index.
pub(super) fn refuse_repeated_indexes<'a>(tables: impl Iterator<Item = &'a Table>) -> Result<(), Error> {
    let mut seen: HashMap<String, (&str, &str)> = HashMap::new();
    for table in tables {
        for index in &table.indexes {
            if let Some((other, name)) = seen.insert(index.name.to_ascii_lowercase(), (&table.name, &index.name)) {
                return Err(Error::Failed(format!(
                    "index {} of {}: {other} declares an index named {name}; index names ignore case and each names one index in the database",
                    index.name, table.name
                )));
            }
        }
    }
    Ok(())
}
