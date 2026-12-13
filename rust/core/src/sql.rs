//! Common SQL helpers: identifiers are escaped via quote; column-parameter equality, batched IN clauses, and row byte lengths.
//! What it should not know: which specific query is being assembled.
//! @see <https://sqlite.org/lang_keywords.html>

use crate::change::{Row, value_json};
use crate::limits::VALUE_CHARS;
use rusqlite::Connection;

/// Quotes an identifier (table, column, index): wraps in double quotes with interior double quotes escaped
#[must_use]
pub fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[must_use]
pub fn quote_all(names: &[String]) -> String {
    names.iter().map(|name| quote(name)).collect::<Vec<_>>().join(", ")
}

/// Quotes a string literal: wraps in single quotes with interior single quotes escaped
#[must_use]
pub fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// JSON path for a column in a JSON object (used by `json_extract`, etc.); declared column names contain only letters, numbers, and underscores, so no escaping is needed
#[must_use]
pub fn json_path(column: &str) -> String {
    format!("$.\"{column}\"")
}

/// Column names of a database table in ordinal order (changeset fields follow this order).
///
/// # Errors
/// Database read error.
pub fn column_names(db: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare_cached(&format!("PRAGMA table_info({})", quote(table)))?
        .query_map([], |row| row.get("name"))?
        .collect()
}

/// Column equality conditions matching parameters: column = ? AND …
#[must_use]
pub fn where_key(columns: &[String]) -> String {
    columns
        .iter()
        .map(|column| format!("{} = ?", quote(column)))
        .collect::<Vec<_>>()
        .join(" AND ")
}

/// Row byte length expression: sum of `octet_length` across columns
#[must_use]
pub fn sized_by(columns: &[String]) -> String {
    columns
        .iter()
        .map(|column| format!("ifnull(octet_length({}), 0)", quote(column)))
        .collect::<Vec<_>>()
        .join(" + ")
}

/// IN condition matching column tuple against rows, returned as batches of `(condition, json_param)`.
/// Passes values as a single JSON array parameter to bypass SQLite bind parameter limits.
/// Each parameter stays within single-value limits: at most `VALUE_CHARS` + 2 characters (JS UTF-16 code units), brackets included,
/// unless a single row is longer and takes a parameter alone.
#[must_use]
pub fn among(columns: &[String], rows: &[Row]) -> Vec<(String, String)> {
    // Matches byte for byte, as keys compare, whatever collation a column has: a referencing column of a table the app created may have
    // another. One column takes the collation on the left: with it only on the right, which SQLite documents as deciding too, SQLite
    // 3.53.4, 3.54.1, and Durable Object SQL compare by the column's when an index on it serves the lookup. Several take it on the right,
    // each pair comparing as `x = y` does: on the left, SQLite uses no index on the columns.
    // @see <https://sqlite.org/datatype3.html#assigning_collating_sequences_from_sql>
    let several = columns.len() > 1;
    let extract: Vec<String> = (0..columns.len())
        .map(|index| format!("json_extract(value, '$[{index}]'){}", if several { " COLLATE BINARY" } else { "" }))
        .collect();
    let left = if several {
        format!("({})", quote_all(columns))
    } else {
        format!("{} COLLATE BINARY", quote_all(columns))
    };
    let condition = format!("{left} IN (SELECT {} FROM json_each(?))", extract.join(", "));
    let mut batches = Vec::new();
    let mut part: Vec<String> = Vec::new();
    let mut size = 0;
    for row in rows {
        let values: Vec<String> = columns
            .iter()
            .map(|column| row.get(column).map_or_else(|| "null".to_owned(), value_json))
            .collect();
        let value = format!("[{}]", values.join(","));
        let chars = value.encode_utf16().count();
        if !part.is_empty() && size + chars > VALUE_CHARS {
            batches.push((condition.clone(), format!("[{}]", part.join(","))));
            part.clear();
            size = 0;
        }
        part.push(value);
        size += chars + 1;
    }
    if !part.is_empty() {
        batches.push((condition, format!("[{}]", part.join(","))));
    }
    batches
}

/// Checks whether a query returns at least one row.
///
/// # Errors
/// Database read error.
pub fn exists(db: &Connection, sql: &str, params: impl rusqlite::Params) -> rusqlite::Result<bool> {
    use rusqlite::OptionalExtension;
    Ok(db.prepare_cached(sql)?.query_row(params, |_| Ok(())).optional()?.is_some())
}

/// Removes JSON paths from stored JSON rows (row column): table is container table, condition filters rows, parameters bind space and owner (owner stores table name).
///
/// # Errors
/// Database write error.
pub fn remove_paths(db: &Connection, table: &str, condition: &str, paths: &[String], space: &str, owner: &str) -> rusqlite::Result<usize> {
    let mut values: Vec<&str> = paths.iter().map(String::as_str).collect();
    values.extend([space, owner]);
    db.execute(
        &format!(
            "UPDATE {table} SET row = json_remove(row, {}) WHERE {condition}",
            vec!["?"; paths.len()].join(", ")
        ),
        rusqlite::params_from_iter(values),
    )
}

/// Most rows one batch holds: callers paging through a table they write as they go read it in batches, so memory stays bounded
/// whatever the table holds.
pub const BATCH_ROWS: i64 = 1000;
/// Bytes after which a batch ends early, a row reaching 2 MB.
const BATCH_BYTES: usize = 4 << 20;

/// Collects the rows `sql` returns, `sql` ending with `LIMIT ?` (callers bind [`BATCH_ROWS`]), stopping once they hold [`BATCH_BYTES`] as
/// `bytes` measures them.
///
/// # Errors
/// Database read error.
pub fn batch<T>(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    mut map: impl FnMut(&rusqlite::Row) -> rusqlite::Result<T>,
    bytes: impl Fn(&T) -> usize,
) -> rusqlite::Result<Vec<T>> {
    let mut statement = db.prepare_cached(sql)?;
    let mut rows = statement.query(params)?;
    let (mut batch, mut held) = (Vec::new(), 0);
    while held < BATCH_BYTES
        && let Some(row) = rows.next()?
    {
        let item = map(row)?;
        held += bytes(&item);
        batch.push(item);
    }
    Ok(batch)
}

/// Helper to query all rows in tests
#[cfg(test)]
pub fn all_rows<T>(db: &Connection, sql: &str, map: impl FnMut(&rusqlite::Row) -> rusqlite::Result<T>) -> Vec<T> {
    db.prepare(sql)
        .unwrap()
        .query_map([], map)
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::types::Value;

    // A batch ends at the row reaching 4 MB, or at its row limit, whichever comes first
    #[test]
    fn batches_end_by_bytes_or_rows() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE wide (n INTEGER PRIMARY KEY, body TEXT)").unwrap();
        for n in 0..10 {
            db.execute("INSERT INTO wide VALUES (?, ?)", rusqlite::params![n, "x".repeat(1 << 20)])
                .unwrap();
        }
        let sizes = |limit: i64| {
            batch(
                &db,
                "SELECT body FROM wide ORDER BY n LIMIT ?",
                [limit],
                |row| row.get::<_, String>(0),
                String::len,
            )
            .unwrap()
            .len()
        };
        assert_eq!(sizes(BATCH_ROWS), 4);
        assert_eq!(sizes(2), 2);
    }

    /// A cascading delete matches all its keys at once: in one parameter they would be up to 16 MB.
    #[test]
    fn among_splits_keys_into_parameters_of_bounded_size() {
        let columns = ["id".to_owned()];
        let rows: Vec<Row> = (0..1100)
            .map(|index| Row(vec![("id".to_owned(), Value::Text(format!("{index:0>500}")))]))
            .collect();
        let batches = among(&columns, &rows);
        let sizes: Vec<usize> = batches.iter().map(|(_, values)| values.len()).collect();
        assert_eq!(batches.len(), 2, "{sizes:?}");
        assert!(sizes.iter().all(|size| *size <= VALUE_CHARS + 2), "{sizes:?}");
        let keys: usize = batches
            .iter()
            .map(|(_, values)| serde_json::from_str::<Vec<serde_json::Value>>(values).unwrap().len())
            .sum();
        assert_eq!(keys, 1100);
    }

    /// A parameter takes rows while it stays within the bound, so it is as long as the bound allows: rows of `["…"]` fill one exactly,
    /// and one more character splits them.
    #[test]
    fn among_fills_each_parameter_up_to_its_bound() {
        let columns = ["id".to_owned()];
        let batches = |second: usize| {
            let rows: Vec<Row> = [100, second]
                .into_iter()
                .map(|length| Row(vec![("id".to_owned(), Value::Text("k".repeat(length)))]))
                .collect();
            among(&columns, &rows)
                .into_iter()
                .map(|(_, values)| values.len())
                .collect::<Vec<_>>()
        };
        // `[["k…"],["k…"]]`: 4 characters around each key, a comma, and 2 brackets
        let second = VALUE_CHARS + 2 - (2 + 1 + 4 + 100 + 4);
        assert_eq!(batches(second), [VALUE_CHARS + 2]);
        assert_eq!(batches(second + 1).len(), 2);
    }
}
