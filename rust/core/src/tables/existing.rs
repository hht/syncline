//! Whether an existing table in the device database matches its declaration: its name and column names as stored, its primary key, the
//! collation of a synced table's key, and its column types. SQLite cannot alter a primary key or a column type, so a difference fails opening and needs a new table.
//! What it should not know: how tables are created or altered.

use super::{Storage, Table};
use crate::error::Error;
use crate::sql::quote;
use rusqlite::{Connection, OptionalExtension};

/// Column in database: name, SQL type name, 1-based index in primary key (0 if not in primary key).
pub struct Stored {
    pub name: String,
    pub sql_type: String,
    pub key: i64,
}

/// Columns of `table` as stored.
pub fn stored_columns(db: &Connection, table: &str) -> rusqlite::Result<Vec<Stored>> {
    db.prepare(&format!("PRAGMA table_info({})", quote(table)))?
        .query_map([], |row| {
            Ok(Stored {
                name: row.get("name")?,
                sql_type: row.get("type")?,
                key: row.get("pk")?,
            })
        })?
        .collect()
}

/// Refuses an existing table that differs from its declaration in a way SQLite cannot alter.
///
/// # Errors
/// `Error::Failed` naming the difference; `Error::Sql` on read failure.
pub fn check(db: &Connection, table: &Table, stored: &[Stored]) -> Result<(), Error> {
    check_case(db, &table.name)?;
    check_column_case(table, stored)?;
    check_key(table, stored)?;
    check_types(table, stored)
}

/// Refuses `name` if its table is stored under another case: SQLite table names ignore case, while Syncline compares them as given.
///
/// # Errors
/// `Error::Failed` if stored under another case; `Error::Sql` on read failure.
fn check_case(db: &Connection, name: &str) -> Result<(), Error> {
    let sql = "SELECT name FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE";
    match db.query_row(sql, [name], |row| row.get::<_, String>(0)).optional()? {
        Some(stored) if stored != name => Err(Error::Failed(format!(
            "{name} is stored as {stored}: table names ignore case, so declare the stored name or choose another"
        ))),
        _ => Ok(()),
    }
}

/// Refuses a declared column stored under another case: SQLite column names ignore case, while Syncline compares them as given, so the
/// column would be added again and refused as a duplicate.
fn check_column_case(table: &Table, stored: &[Stored]) -> Result<(), Error> {
    for column in &table.columns {
        if let Some(existing) = stored
            .iter()
            .find(|existing| existing.name.eq_ignore_ascii_case(&column.name) && existing.name != column.name)
        {
            return Err(Error::Failed(format!(
                "{}.{} is stored as {}: column names ignore case, so declare the stored name or choose another",
                table.name, column.name, existing.name
            )));
        }
    }
    Ok(())
}

/// Existing table primary key must match declaration: SQLite cannot alter table primary keys; writing or scanning with mismatched primary keys leads to errors or omitted rows.
fn check_key(table: &Table, stored: &[Stored]) -> Result<(), Error> {
    let mut key: Vec<&Stored> = stored.iter().filter(|column| column.key > 0).collect();
    key.sort_by_key(|column| column.key);
    let key: Vec<&str> = key.iter().map(|column| column.name.as_str()).collect();
    if key == table.key {
        return Ok(());
    }
    Err(Error::Failed(format!(
        "primary key of {} changed (database has {}, declared has {}): primary keys cannot change: when the columns are the same, list them in primaryKey() in the stored order, otherwise use a new table",
        table.name,
        key.join(", "),
        table.key.join(", ")
    )))
}

/// Existing column types must match declaration (compared by storage class; database text(20) and declared text store identically): SQLite cannot alter column types, STRICT tables reject new types.
fn check_types(table: &Table, stored: &[Stored]) -> Result<(), Error> {
    for column in &table.columns {
        let Some(existing) = stored.iter().find(|existing| existing.name == column.name) else {
            continue;
        };
        if Storage::of(&existing.sql_type) != Some(column.storage) {
            return Err(Error::Failed(format!(
                "type of {}.{} changed (database has {}, declared has {}): column types cannot change; use a new table",
                table.name,
                column.name,
                existing.sql_type.to_lowercase(),
                column.storage
            )));
        }
    }
    Ok(())
}

/// Refuses a key column of an existing synced table that compares other than byte for byte: the cloud compares keys byte for byte, as
/// Syncline creates its tables without a collation, so a device key comparing otherwise would hold as one row what the cloud holds as
/// several. The key index keeps rows apart, and the column's own collation decides every other comparison: finding a row, a download's
/// key range and order. A sole INTEGER key is the rowid, with no index and nothing to collate.
/// @see <https://sqlite.org/datatype3.html#collation>
/// @see <https://sqlite.org/pragma.html#pragma_index_xinfo>
///
/// # Errors
/// `Error::Failed` if a key column compares otherwise; `Error::Sql` on read failure.
pub fn check_key_collation(db: &Connection, table: &Table) -> Result<(), Error> {
    let sql = "SELECT x.name, x.coll FROM pragma_index_list(?) AS l, pragma_index_xinfo(l.name) AS x WHERE l.origin = 'pk' AND x.key";
    let collated = db
        .prepare(sql)?
        .query_map([&table.name], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .find(|(_, collation)| !collation.eq_ignore_ascii_case("BINARY"));
    if let Some((column, collation)) = collated {
        return Err(Error::Failed(format!(
            "key column {}.{column} of a synced table compares by {collation}: the cloud compares keys byte for byte, so declare it in a new table without COLLATE",
            table.name
        )));
    }
    // Reading no row, whether a text key column compares 'a' equal to 'A' or to 'a ', as the built-in collations other than BINARY (NOCASE,
    // RTRIM) do: a compound SELECT's column takes the collation of its first SELECT's, here the table column's, which no PRAGMA reports.
    // Numbers compare alike under every collation.
    // @see <https://github.com/sqlite/sqlite/blob/version-3.54.1/src/select.c> (sqlite3SubqueryColumnTypes; substExpr keeps the collation
    // in a condition pushed into each SELECT)
    let text = table
        .columns
        .iter()
        .filter(|column| table.key.contains(&column.name) && matches!(column.storage, Storage::Text));
    for column in text {
        let sql = format!(
            "SELECT count(*) FROM (SELECT {} AS k FROM {} WHERE 0 UNION ALL SELECT 'a') WHERE k IN ('A', 'a ')",
            quote(&column.name),
            quote(&table.name)
        );
        if db.query_row(&sql, [], |row| row.get::<_, i64>(0))? > 0 {
            return Err(Error::Failed(format!(
                "key column {}.{} of a synced table is declared with a COLLATE other than BINARY: the cloud compares keys byte for byte, so declare it in a new table without COLLATE",
                table.name, column.name
            )));
        }
    }
    Ok(())
}
