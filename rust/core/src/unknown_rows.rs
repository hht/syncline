//! How rows that cannot fit into local synced tables for a space are retained in `_syncline_unknown`: rows of tables not yet existing locally (cloud newer than device), and rows whose values do not fit local columns,
//! stored by canonical primary key string representation, overwritten on put, removed on delete, cleared when cloud clears; subsequently retrieved by `SyncedTables` to reattempt writing into synced tables.
//! Dropped tables have their retained rows discarded across all spaces (`clear_table`). All executed within local transactions opened by callers.
//! What it should not know: when to restore, which table to restore into.

use crate::change::Row;
use crate::error::Error;
use crate::keys::{in_range, key_text, stored_columns};
use crate::protocol::KeyRange;
use crate::sql::{exists, remove_paths};
use rusqlite::types::Value;
use rusqlite::{Connection, params, params_from_iter};

pub struct UnknownRows {
    space: String,
}

/// A retained row: primary key as stored, primary key, and full row.
pub struct Retained {
    pub stored: String,
    pub key: Row,
    pub row: Row,
}

impl UnknownRows {
    #[must_use]
    pub fn new(space: &str) -> Self {
        UnknownRows { space: space.to_owned() }
    }

    /// Returns whether this table has retained rows.
    ///
    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn has(&self, db: &Connection, table: &str) -> rusqlite::Result<bool> {
        exists(
            db,
            "SELECT 1 FROM _syncline_unknown WHERE space = ? AND name = ? LIMIT 1",
            params![self.space, table],
        )
    }

    /// Stores a row.
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn put(&self, db: &Connection, table: &str, key: &Row, row: &Row) -> rusqlite::Result<()> {
        db.prepare_cached(
            "INSERT INTO _syncline_unknown (name, row, space, key) VALUES (?, ?, ?, ?) ON CONFLICT (space, name, key) DO UPDATE SET row = excluded.row",
        )?
        .execute(params![table, row.json(), self.space, key_text(key)])?;
        Ok(())
    }

    /// Deletes a retained row.
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn del(&self, db: &Connection, table: &str, key: &Row) -> rusqlite::Result<()> {
        db.prepare_cached("DELETE FROM _syncline_unknown WHERE space = ? AND name = ? AND key = ?")?
            .execute(params![self.space, table, key_text(key)])?;
        Ok(())
    }

    /// Clears retained rows for this table (matching primary key `range` if specified); clears all for this space if table is None.
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn clear(&self, db: &Connection, table: Option<&str>, range: Option<&KeyRange>) -> rusqlite::Result<()> {
        let Some(table) = table else {
            db.execute("DELETE FROM _syncline_unknown WHERE space = ?", [&self.space])?;
            return Ok(());
        };
        let (condition, bindings) = range.map_or_else(
            || ("1".to_owned(), Vec::new()),
            |range| in_range(&stored_columns(&range.key, "key"), range),
        );
        let mut values = vec![Value::Text(self.space.clone()), Value::Text(table.to_owned())];
        values.extend(bindings);
        db.execute(
            &format!("DELETE FROM _syncline_unknown WHERE space = ? AND name = ? AND {condition}"),
            params_from_iter(values),
        )?;
        Ok(())
    }

    /// Removes columns from retained rows of this table (`paths` are JSON paths for each column).
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn drop_columns(&self, db: &Connection, table: &str, paths: &[String]) -> rusqlite::Result<()> {
        remove_paths(db, "_syncline_unknown", "space = ? AND name = ?", paths, &self.space, table)?;
        Ok(())
    }

    /// Retained rows for this table in primary key order after the key stored as `after` (from the start if None), at most `rows`
    /// ([`crate::sql::batch`]): callers writing rows back delete each one written, so reading all at once would hold the whole table.
    ///
    /// # Errors
    /// Returns an error if reading the database fails or retained rows cannot be parsed.
    pub fn batch(&self, db: &Connection, table: &str, after: Option<&str>, rows: i64) -> Result<Vec<Retained>, Error> {
        crate::sql::batch(
            db,
            "SELECT key, row FROM _syncline_unknown WHERE space = ? AND name = ? AND key > ? ORDER BY key LIMIT ?",
            params![self.space, table, after.unwrap_or_default(), rows],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            |(key, row)| key.len() + row.len(),
        )?
        .into_iter()
        .map(|(stored, row)| {
            Ok(Retained {
                key: parsed(&stored)?,
                row: parsed(&row)?,
                stored,
            })
        })
        .collect()
    }
}

/// Dropped table: discards its retained rows across all spaces, matching the name ignoring case, as SQLite matches table names.
///
/// # Errors
/// Returns an error if writing to the database fails.
pub fn clear_table(db: &Connection, table: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM _syncline_unknown WHERE name = ? COLLATE NOCASE", [table])?;
    Ok(())
}

fn parsed(text: &str) -> Result<Row, Error> {
    serde_json::from_str(text).map_err(|error| Error::Failed(format!("failed to parse retained row: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Paging by the last stored key returns every retained row of the table once, in key order, whatever the page size
    #[test]
    fn batches_return_every_retained_row_once_in_key_order_whatever_their_size() {
        let ids = ["a", "a\"", "aa", "b", "é", "😀", "z", "", " ", "a\\"];
        let db = crate::internal::prepared_in_memory();
        let unknown = UnknownRows::new("");
        for id in ids {
            let key = Row(vec![("id".to_owned(), Value::Text(id.to_owned()))]);
            unknown.put(&db, "t", &key, &key).unwrap();
        }
        UnknownRows::new("other").put(&db, "t", &Row(vec![]), &Row(vec![])).unwrap();
        let mut expected: Vec<String> = ids
            .iter()
            .map(|id| key_text(&Row(vec![("id".to_owned(), Value::Text((*id).to_owned()))])))
            .collect();
        expected.sort();
        for rows in 1..=12 {
            let (mut seen, mut after) = (Vec::new(), None);
            loop {
                let batch = unknown.batch(&db, "t", after.as_deref(), rows).unwrap();
                let Some(last) = batch.last() else { break };
                after = Some(last.stored.clone());
                seen.extend(batch.into_iter().map(|retained| retained.stored));
            }
            assert_eq!(seen, expected, "{rows} per batch");
        }
    }
}
