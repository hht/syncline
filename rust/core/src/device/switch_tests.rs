//! Tests of a private owner switch cut off anywhere, on database files in WAL mode, as phones store them.

use super::{Device, Options};
use crate::database::Database;
use crate::recorder::Config;
use rusqlite::Connection;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const SECRET: &str = "alice secret payload";

fn connect(directory: &Path) -> Connection {
    let connection = Connection::open(directory.join("test.db")).unwrap();
    connection.execute_batch("PRAGMA journal_mode = WAL").unwrap();
    connection
}

fn open(connection: Connection, owner: &str) -> Device {
    let text =
        |name: &str| json!({ "name": name, "field": name, "storage": "text", "notNull": name == "id", "boolean": false, "json": false });
    let synced = json!([{ "name": "note", "key": ["id"], "columns": [text("id"), text("body")], "indexes": [], "foreignKeys": [] }]);
    let none = json!([]);
    let config = json!({ "synced": synced, "localOnly": none, "readOnly": none, "retired": none, "schemas": none });
    let config: Config = serde_json::from_value(config).unwrap();
    crate::tables::define(&connection, &config.synced, &[]).unwrap();
    let options = Options {
        config,
        owner: Some(owner.to_owned()),
        discard_pending: true,
        checksum: None,
    };
    Device::open(Database::new(connection).unwrap(), options, Box::new(|| "client".to_owned()))
        .map_err(|(_, error)| error)
        .unwrap()
}

/// Copies the database files as an app killed now leaves them.
fn copy(from: &Path, to: &Path) {
    std::fs::create_dir(to).unwrap();
    for name in ["test.db", "test.db-wal"] {
        if from.join(name).exists() {
            std::fs::copy(from.join(name), to.join(name)).unwrap();
        }
    }
}

fn holds_secret(directory: &Path) -> bool {
    std::fs::read_dir(directory).unwrap().any(|entry| {
        let bytes = std::fs::read(entry.unwrap().path()).unwrap();
        bytes.windows(SECRET.len()).any(|window| window == SECRET.as_bytes())
    })
}

/// What the device holds of its owner: rows, version, whether it downloads in full, and pending writes.
fn held(device: &Device) -> (i64, Option<i64>, Option<i64>, i64) {
    let one = |sql: &str| device.db.connection().query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    let last = |sql: &str| {
        device
            .db
            .connection()
            .query_row(sql, [], |row| row.get::<_, Option<i64>>(0))
            .unwrap()
    };
    (
        one("SELECT count(*) FROM note"),
        last("SELECT max(version) FROM _syncline_cookie"),
        last("SELECT max(refetch) FROM _syncline_cookie"),
        one("SELECT count(*) FROM _syncline_pending"),
    )
}

#[test]
fn a_switch_of_owner_killed_at_any_statement_leaves_the_owner_before_whole_or_gone_and_the_next_open_finishes_it() {
    let root = std::env::temp_dir().join(format!("syncline-switch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let live = root.join("live");
    std::fs::create_dir_all(&live).unwrap();
    let alice = open(connect(&live), "alice");
    let db = alice.db.connection();
    db.execute("INSERT INTO note (id, body) VALUES ('n1', ?)", [SECRET]).unwrap();
    db.execute_batch(
        "INSERT INTO _syncline_cookie (version, nonce, space) VALUES (7, 7, '');
         INSERT INTO _syncline_pending (client, id, changes, changeset) VALUES ('client', 1, '[]', x'');",
    )
    .unwrap();
    let before = held(&alice);
    drop(alice);

    let killed: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let (from, to, copies) = (live.clone(), root.clone(), Arc::clone(&killed));
    let mut connection = connect(&live);
    connection
        .trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(move |event: TraceEvent<'_>| {
                if let TraceEvent::Stmt(..) = event {
                    let mut copies = copies.lock().unwrap();
                    let directory = to.join(copies.len().to_string());
                    copy(&from, &directory);
                    copies.push(directory);
                }
            }),
        )
        .unwrap();
    let bob = open(connection, "bob");
    assert_eq!(held(&bob), (0, None, None, 0));
    drop(bob);

    let killed = killed.lock().unwrap();
    let mut whole = 0;
    for directory in killed.iter() {
        let again = directory.with_extension("alice");
        copy(directory, &again);
        let left = held(&open(connect(&again), "alice"));
        whole += usize::from(left == before);
        assert!([before, (0, None, None, 0)].contains(&left), "{}: {left:?}", directory.display());
        // Read while open: a clean close would write the WAL back, which an app killed again never does
        let bob = open(connect(directory), "bob");
        assert_eq!(held(&bob), (0, None, None, 0));
        assert!(!holds_secret(directory), "{}", directory.display());
    }
    // Killed both before the rows went and after
    assert!(whole > 10 && killed.len() - whole > 3, "{whole} of {}", killed.len());
    std::fs::remove_dir_all(&root).unwrap();
}
