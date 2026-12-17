//! Reading recorded changes: converts changesets from synced tables into uploadable changes
//! (errors if modifying read-only tables, values must be transferable to JS, row and per-write size limits apply),
//! and reads touched rows from local-only tables; keeps rows from tables with Standard Schema for JS validation.
//! What it should not know: how recording starts or stops, or how changes are re-applied.

use super::{Recorder, Stored};
use crate::change::{Change, MAX_SAFE_INTEGER, Row};
use crate::changeset::{self, RowChange};
use crate::error::Error;
use crate::sql::{column_names, quote, sized_by, where_key};
use crate::tables::Table;
use crate::validation;
use rusqlite::Connection;
use rusqlite::types::Value;
use std::collections::HashMap;

impl Recorder {
    /// Touched tables can only be synced tables, local-only tables, and the shadow tables a virtual table such as an FTS5 index writes
    /// as an app trigger or statement writes it (defensive mode refuses writing them directly); touched rows from local-only tables are
    /// validated against declarations. Returns touched local-only tables, which callers collect into a set.
    /// @see <https://sqlite.org/vtab.html#xshadowname>
    pub(super) fn check_local(&self, db: &Connection, all: &[u8], rows: &mut Vec<Stored>) -> Result<Vec<String>, Error> {
        let mut changed: Vec<String> = Vec::new();
        let mut columns: HashMap<String, Vec<String>> = HashMap::new();
        let mut shadows: Option<Vec<String>> = None;
        for change in changeset::parse(all)? {
            let table = change.table().to_owned();
            let table = table.as_str();
            let Some(declared) = self.local_only.iter().find(|declared| declared.name == table) else {
                if !self.synced.iter().any(|declared| declared.name == table) && !shadow(db, &mut shadows, table)? {
                    return Err(Error::Failed(format!(
                        "local write can only modify synced or local-only tables: {table}"
                    )));
                }
                continue;
            };
            changed.push(table.to_owned());
            // Insert provides full row; update before values contain primary key: read stored full row by primary key
            let values: Vec<Option<Value>> = match change {
                RowChange::Insert { after, .. } => after.into_iter().map(Some).collect(),
                RowChange::Update { before, .. } => before,
                RowChange::Delete { .. } => continue,
            };
            if !columns.contains_key(table) {
                columns.insert(table.to_owned(), column_names(db, table)?);
            }
            let key = Row(columns[table]
                .iter()
                .zip(values)
                .filter_map(|(column, value)| value.map(|value| (column.clone(), value)))
                .collect());
            self.keep(table, validation::check(db, declared, false, &key)?, rows);
        }
        Ok(changed)
    }

    /// Keeps read rows for JS Standard Schema validation: only for tables with declared schemas
    pub(super) fn keep(&self, table: &str, row: Row, rows: &mut Vec<Stored>) {
        if self.schemas.contains(table) {
            rows.push(Stored {
                table: table.to_owned(),
                row,
            });
        }
    }

    /// Converts synced table changeset into rows to upload: insert provides full row, update provides primary key and changed columns, delete provides primary key; _extra is written only by sync and retired columns are no longer synced, so neither is uploaded
    pub(super) fn changes_of(&self, db: &Connection, recorded: &[u8]) -> Result<Vec<Change>, Error> {
        let mut orders: HashMap<String, Vec<String>> = HashMap::new();
        let mut changes = Vec::new();
        for change in changeset::parse(recorded)? {
            let table = change.table().to_owned();
            // Never fails: the synced session records only synced tables (`Recorder::start`).
            let (Some(declared), Some(known)) = (self.synced.iter().find(|declared| declared.name == table), self.known.get(&table)) else {
                return Err(Error::Failed(format!("local write can only modify synced tables: {table}")));
            };
            if !orders.contains_key(&table) {
                orders.insert(table.clone(), column_names(db, &table)?);
            }
            let order = &orders[&table];
            // `validated`: validation reads the row the write stored, which a delete has not
            let named = |values: &[Option<Value>], only: Option<&[String]>, validated: bool| -> Result<Row, Error> {
                let mut row = Vec::new();
                for (column, value) in order.iter().zip(values) {
                    let Some(value) = value else { continue };
                    if known.contains(column) && only.is_none_or(|only| only.contains(column)) {
                        transferable(
                            &table,
                            validated && declared.columns.iter().any(|declared| declared.name == *column),
                            value,
                        )?;
                        row.push((column.clone(), value.clone()));
                    }
                }
                Ok(Row(row))
            };
            let all = |values: Vec<Value>| values.into_iter().map(Some).collect::<Vec<_>>();
            match change {
                RowChange::Insert { after, .. } => changes.push(Change::Put {
                    row: named(&all(after), None, true)?,
                    table,
                }),
                RowChange::Delete { before, .. } => changes.push(Change::Del {
                    key: named(&all(before), Some(&declared.key), false)?,
                    table,
                }),
                RowChange::Update { before, after, .. } => {
                    // Kept even when it changes no uploaded column (only `_extra`): committing a write replays its changes over the
                    // rows it recorded, which restores `_extra`, and the cloud drops a patch giving only the key.
                    let row = named(&after, None, true)?;
                    let mut patched = named(&before, Some(&declared.key), true)?;
                    patched.0.extend(row.0);
                    changes.push(Change::Patch { row: patched, table });
                }
            }
        }
        Ok(changes)
    }

    /// Adds to `row`, a put or patch of `table`, the columns of each atomic group it changes some of and leaves the rest of out, with
    /// their values in `stored`, the row the write stored.
    pub(super) fn complete(&self, table: &str, row: &mut Row, stored: &Row) -> Result<(), Error> {
        let given = |column: &String| row.0.iter().any(|(name, _)| name == column);
        let left_out: Vec<(String, Value)> = self
            .atomic
            .get(table)
            .into_iter()
            .flatten()
            .filter(|group| group.iter().any(given))
            .flatten()
            .filter_map(|column| stored.0.iter().find(|(name, _)| name == column && !given(column)).cloned())
            .collect();
        for (_, value) in &left_out {
            transferable(table, true, value)?;
        }
        row.0.extend(left_out);
        Ok(())
    }

    /// Total bytes of a row's synced columns in database, `_extra` included: it holds the columns only a newer release declares, which the
    /// cloud counts, so the device counts them too, as their JSON object: more than the cloud counts by their names and the escapes of
    /// quotes, backslashes, and control characters, so a device refuses a little early, never later than the cloud holds the write.
    /// The row exists: a changeset records each row's net change, so a put or patch row is stored when the write finishes.
    pub(super) fn row_bytes(&self, db: &Connection, table: &Table, row: &Row) -> Result<usize, Error> {
        let sql = format!(
            "SELECT {} + ifnull(octet_length(_extra), 0) FROM {} WHERE {}",
            sized_by(&self.known[&table.name]),
            quote(&table.name),
            where_key(&table.key)
        );
        let bytes: i64 = db.prepare_cached(&sql)?.query_row(
            rusqlite::params_from_iter(row.pick(&table.key).0.into_iter().map(|(_, value)| value)),
            |found| found.get(0),
        )?;
        Ok(usize::try_from(bytes).unwrap_or(0))
    }
}

/// Whether `table` is a shadow table, loading their names once per write.
/// @see <https://sqlite.org/pragma.html#pragma_table_list>
fn shadow(db: &Connection, shadows: &mut Option<Vec<String>>, table: &str) -> rusqlite::Result<bool> {
    if shadows.is_none() {
        let mut statement = db.prepare_cached("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'")?;
        *shadows = Some(statement.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?);
    }
    Ok(shadows.as_ref().is_some_and(|names| names.iter().any(|name| name == table)))
}

/// Uploaded values must be transferable to JS (values a write does not upload, such as the rest of a deleted row, need not be): integers within safe JS integer range, finite reals, not BLOB (rows are uploaded via JSON,
/// which writes non-finite numbers as null; synced tables do not store BLOB).
fn transferable(table: &str, validated: bool, value: &Value) -> Result<(), Error> {
    match value {
        Value::Integer(integer) if integer.unsigned_abs() > MAX_SAFE_INTEGER.unsigned_abs() => Err(Error::Failed(format!(
            "integer in table {table} exceeds safe JS integer range: {integer}"
        ))),
        // Validation rejects them in the declared columns of rows a write stores, naming the column; it never reads the key of a deleted
        // row, nor a column a later release added (it stays after a rollback).
        Value::Real(real) if !validated && !real.is_finite() => Err(Error::Failed(format!("real in table {table} is not finite: {real}"))),
        Value::Blob(_) => Err(Error::Failed(format!("changeset for {table} contains unsupported field type 4"))),
        _ => Ok(()),
    }
}
