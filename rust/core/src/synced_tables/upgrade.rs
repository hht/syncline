//! Upgrades local synced tables to current table definitions on open: newly appeared columns are restored from `_extra`, undeclared columns moved into `_extra`, tables previously absent locally restored from `_syncline_unknown`,
//! without redownloading.
//! What it should not know: whether to trigger full resync, rollback, and replay.

use super::{SyncedTables, unfit};
use crate::change::Row;
use crate::effects::Effects;
use crate::error::Error;
use crate::keys::{in_range, key_values};
use crate::protocol::KeyRange;
use crate::sql::{column_names, json_path, quote, where_key};
use crate::staged_write::SyncedTable;
use rusqlite::types::Value;
use rusqlite::{Connection, params, params_from_iter};
use std::collections::HashMap;

impl SyncedTables {
    /// First open after upgrade: newly added tables populate previously retained rows, new columns on existing tables are restored from `_extra`, all without redownloading.
    /// Private space rolled back pending mutations before this and replays them afterwards, ensuring pre-upgrade changesets do not reinsert stale `_extra`.
    ///
    /// # Errors
    /// Returns an error if reading or writing the database fails.
    pub fn upgrade(&self, db: &Connection, effects: &mut Effects) -> Result<(), Error> {
        let mut seen = HashMap::new();
        for row in db
            .prepare("SELECT name, columns FROM _syncline_columns")?
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        {
            let (name, columns) = row?;
            let columns: Vec<String> =
                serde_json::from_str(&columns).map_err(|error| Error::Failed(format!("failed to parse recorded columns: {error}")))?;
            seen.insert(name, columns);
        }
        for name in &self.names {
            upgrade_table(db, &self.tables[name], seen.get(name), effects)?;
        }
        // Rows previously retained because values did not fit local columns (write): reattempt restore, recovering once app updates to matching types.
        for name in &self.names {
            self.restore_unknown(db, name, effects)?;
        }
        Ok(())
    }

    /// Rows stored in unknown rows for this synced table (stored before upgrade or with incompatible values): writes each into the table,
    /// clearing it from unknown rows once written. Rows that still do not fit stay where they are, unwritten, reported once per table:
    /// every open tries again, recovering once the app updates to matching types.
    pub(super) fn restore_unknown(&self, db: &Connection, name: &str, effects: &mut Effects) -> Result<(), Error> {
        let synced = &self.tables[name];
        let (mut kept, mut reason) = (0, None);
        let mut after: Option<String> = None;
        loop {
            let batch = self.unknown.batch(db, name, after.as_deref(), crate::sql::BATCH_ROWS)?;
            let Some(last) = batch.last() else { break };
            after = Some(last.stored.clone());
            for retained in batch {
                match unfit(db, synced, &retained.row)? {
                    None => {
                        self.unknown.del(db, name, &retained.key)?;
                        effects.touch(name);
                    }
                    Some(unfit) => {
                        kept += 1;
                        reason.get_or_insert(unfit);
                    }
                }
            }
        }
        if let Some(reason) = reason {
            effects.report(format!(
                "syncline: {kept} row(s) in {name} do not fit the local columns, still retained: {reason}"
            ));
        }
        Ok(())
    }
}

/// Synced table upgrade: `before` is the list of columns recorded on previous open, or None if newly added table; a table without `_extra`
/// is new as well (the app dropped it and declaring recreated it), and one with `_extra` may be (the app renamed a synced table to its name).
fn upgrade_table(db: &Connection, table: &SyncedTable, before: Option<&Vec<String>>, effects: &mut Effects) -> Result<(), Error> {
    let record = || {
        db.execute(
            "INSERT OR REPLACE INTO _syncline_columns VALUES (?, ?)",
            params![
                table.name,
                serde_json::to_string(&table.columns).expect("column names serialize to JSON")
            ],
        )
    };
    let extra = column_names(db, &table.name)?.iter().any(|column| column == "_extra");
    if !extra {
        db.execute(&format!("ALTER TABLE {} ADD COLUMN _extra TEXT", quote(&table.name)), [])?;
    }
    let Some(before) = before.filter(|_| extra) else {
        record()?;
        return Ok(());
    };
    let added: Vec<&String> = table.columns.iter().filter(|column| !before.contains(column)).collect();
    for column in &added {
        // Move values out of `_extra`; set `_extra` to NULL when left with an empty object.
        let path = json_path(column);
        let mv = format!(
            "UPDATE {} SET {} = json_extract(_extra, ?), _extra = nullif(json_remove(_extra, ?), '{{}}') WHERE json_type(_extra, ?) IS NOT NULL",
            quote(&table.name),
            quote(column)
        );
        if let Err(error) = db.execute(&mv, params![path, path, path]) {
            // Some values do not fit this column (incompatible column types across sides): move row-by-row, leaving incompatible values in `_extra` and reporting without failing open (which would fail repeatedly).
            let error = Error::from(error);
            if !error.is_constraint(db) {
                return Err(error);
            }
            move_each(db, table, column, &mv, &path, effects)?;
        }
    }
    if !added.is_empty() {
        record()?;
    }
    Ok(())
}

/// Moves row-by-row in batches by primary key using `mv` (UPDATE moving path from `_extra` into column), leaving values that do not fit in
/// `_extra` and reporting row count. Pages by key rather than rowid, which a table the app created `WITHOUT ROWID` has not; each page
/// starts after the last key of the previous one, as rows that do not fit still match.
fn move_each(db: &Connection, table: &SyncedTable, column: &str, mv: &str, path: &str, effects: &mut Effects) -> Result<(), Error> {
    let name = &table.name;
    let key: Vec<String> = table.key.iter().map(|column| quote(column)).collect();
    let mut kept = 0;
    let mut after: Option<Row> = None;
    loop {
        let range = KeyRange {
            key: table.key.clone(),
            after: after.clone(),
            until: None,
        };
        let (condition, bindings) = in_range(&key, &range);
        let sql = format!(
            "SELECT {} FROM {} WHERE json_type(_extra, ?) IS NOT NULL AND {condition} ORDER BY {} LIMIT 1000",
            key.join(", "),
            quote(name),
            key.join(", ")
        );
        let mut values = vec![Value::Text(path.to_owned())];
        values.extend(bindings);
        let rows: Vec<Row> = db
            .prepare(&sql)?
            .query_map(params_from_iter(values), |row| {
                Ok(Row(table
                    .key
                    .iter()
                    .enumerate()
                    .map(|(index, column)| Ok((column.clone(), row.get::<_, Value>(index)?)))
                    .collect::<rusqlite::Result<_>>()?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let Some(last) = rows.last().cloned() else { break };
        let one = format!("{mv} AND {}", where_key(&table.key));
        for row in rows {
            let mut values = vec![Value::Text(path.to_owned()); 3];
            values.extend(key_values(&table.key, &row));
            if let Err(error) = db.execute(&one, params_from_iter(values)) {
                let error = Error::from(error);
                if !error.is_constraint(db) {
                    return Err(error);
                }
                kept += 1;
            }
        }
        after = Some(last);
    }
    effects.report(format!(
        "syncline: {name}.{column} has {kept} row(s) whose values do not fit the local column, kept in _extra"
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_that_do_not_fit_stay_in_extra_across_batches_of_a_table_without_rowid() {
        let db = crate::internal::prepared_in_memory();
        // A key of two columns, compared as a row value; 1,001 rows that do not fit fill more than a page, and a row that fits follows them
        db.execute_batch(
            r#"CREATE TABLE workbook (a TEXT NOT NULL, b INTEGER NOT NULL, runs INTEGER, _extra TEXT, PRIMARY KEY (a, b)) STRICT, WITHOUT ROWID;
               WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
               INSERT INTO workbook (a, b, _extra) SELECT 'w', i, '{"runs":"abc"}' FROM n;
               INSERT INTO workbook (a, b, _extra) VALUES ('x', 0, '{"runs":4}');"#,
        )
        .unwrap();
        let key = vec!["a".to_owned(), "b".to_owned()];
        let table = SyncedTable::new("workbook", vec!["a".to_owned(), "b".to_owned(), "runs".to_owned()], key.clone());
        let mut effects = Effects::default();
        // Opening upgrades inside a transaction, where a constraint failure leaves the value in `_extra`
        db.execute_batch("BEGIN").unwrap();
        upgrade_table(&db, &table, Some(&key), &mut effects).unwrap();
        let (kept, runs): (i64, i64) = db
            .query_row("SELECT count(_extra), sum(runs) FROM workbook", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!((kept, runs), (1001, 4));
        assert_eq!(
            effects.reports,
            ["syncline: workbook.runs has 1001 row(s) whose values do not fit the local column, kept in _extra"]
        );
    }
}
