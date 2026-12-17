//! Whether an existing table in the device database matches its declaration: its name and column names as stored, its primary key, the
//! collation of a synced table's key, its column types, and the generated columns it holds. SQLite cannot alter a primary key or a column type, so a difference fails opening and needs a new table.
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

/// Refuses a declared column that the existing table holds as a generated column: `PRAGMA table_info`, which Syncline reads columns by,
/// leaves generated columns out, so Syncline would add the column again, which SQLite refuses as a duplicate column name. A generated
/// column the declaration leaves out stays, outside sync, and a download rebuilding a synced table drops it, as it drops `COLLATE`.
/// @see <https://sqlite.org/gencol.html>
/// @see <https://sqlite.org/pragma.html#pragma_table_xinfo>
///
/// # Errors
/// `Error::Failed` naming the table and its refused columns; `Error::Sql` on read failure.
pub fn check_generated(db: &Connection, table: &Table) -> Result<(), Error> {
    // Hidden 2 marks a VIRTUAL generated column and 3 a STORED one
    let generated = db
        .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)")?
        .query_map([&table.name], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let refused: Vec<String> = generated
        .into_iter()
        .filter(|name| table.columns.iter().any(|column| column.name.eq_ignore_ascii_case(name)))
        .collect();
    if refused.is_empty() {
        return Ok(());
    }
    let (name, refused) = (&table.name, refused.join(", "));
    Err(Error::Failed(format!(
        "table {name} declares generated columns ({refused}): Syncline adds declared columns as stored ones; drop them from the table, or declare the table without them"
    )))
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

#[cfg(test)]
mod tests {
    use crate::error::Error;
    use crate::tables::{Table, define};
    use rusqlite::Connection;
    use serde_json::json;

    fn workbook() -> Vec<Table> {
        let column = |name: &str, storage: &str| json!({ "name": name, "field": name, "storage": storage, "notNull": false, "default": null, "boolean": false, "json": false });
        let columns = [column("id", "text"), column("title", "text"), column("done", "integer")];
        serde_json::from_value(json!([{ "name": "workbook", "columns": columns, "key": ["id"], "indexes": [], "foreignKeys": [] }]))
            .unwrap()
    }

    fn refused(defined: Result<(), Error>) -> String {
        match defined {
            Err(Error::Failed(message)) => message,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    // `PRAGMA table_info` leaves generated columns out: a declared one was added again, failing as a duplicate column name, while one the
    // declaration leaves out stays. @see <https://sqlite.org/gencol.html>
    #[test]
    fn a_declared_generated_column_fails_opening_and_an_undeclared_one_stays() {
        // Columns after `id` and `title`, and the declared ones generated
        for (columns, generated) in [
            ("done INTEGER, initial TEXT AS (substr(title, 1, 1))", ""),
            ("done INTEGER, initial TEXT AS (substr(title, 1, 1)) STORED", ""),
            ("done INTEGER, finished INTEGER AS (done = 1)", ""),
            ("done INTEGER AS (length(title) > 3)", "done"),
            ("done INTEGER AS (length(title) > 3) STORED", "done"),
            ("Done INTEGER AS (length(title) > 3)", "Done"),
        ] {
            let schema = format!("CREATE TABLE workbook (id TEXT PRIMARY KEY, title TEXT, {columns})");
            for synced in [true, false] {
                let db = Connection::open_in_memory().unwrap();
                db.execute_batch(&schema).unwrap();
                let defined = if synced {
                    define(&db, &workbook(), &[])
                } else {
                    define(&db, &[], &workbook())
                };
                if generated.is_empty() {
                    defined.unwrap();
                    let names = crate::sql::all_rows(&db, "SELECT name FROM pragma_table_xinfo('workbook')", |row| {
                        row.get::<_, String>(0)
                    });
                    assert_eq!(names.len(), 4, "{schema}: the undeclared generated column stays");
                    continue;
                }
                assert_eq!(
                    refused(defined),
                    format!(
                        "table workbook declares generated columns ({generated}): Syncline adds declared columns as stored ones; drop them from the table, or declare the table without them"
                    ),
                    "{schema}"
                );
                // Dropping it, the recovery the message gives, opens the table, which the declared column rejoins as a stored one.
                db.execute_batch(&format!("ALTER TABLE workbook DROP COLUMN {generated}")).unwrap();
                if synced {
                    define(&db, &workbook(), &[])
                } else {
                    define(&db, &[], &workbook())
                }
                .unwrap();
                let stored = crate::sql::all_rows(&db, "SELECT name FROM pragma_table_xinfo('workbook') WHERE hidden = 0", |row| {
                    row.get::<_, String>(0)
                });
                assert_eq!(stored, ["id", "title", "done"], "{schema}");
            }
        }
    }
}
