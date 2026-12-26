//! Host tests of a sync thread that panics: JS hears `broken`, and the database file is free for the next handle.

use super::tests::{Library, opening};
use crate::Handle;
use serde_json::{Value as Json, json};

#[test]
fn a_sync_thread_that_panics_while_setting_up_delivers_broken_and_ends_leaving_the_file_to_the_next() {
    let _watchdog = crate::watchdog();
    let directory = crate::scratch("host-setup");
    let path = directory.join("test.db");
    let broken = Handle::prepared(path.clone(), || panic!("no TLS provider")).unwrap();
    broken.send(json!({ "type": "open", "id": 1, "options": opening() }).to_string());
    let batch: Json = serde_json::from_str(&broken.next().unwrap()).unwrap();
    let message = "Syncline sync thread panicked: no TLS provider";
    assert_eq!(batch, json!([{ "type": "broken", "message": message }]));
    assert_eq!(broken.next(), None);
    let next = Handle::start(path).unwrap();
    next.send(json!({ "type": "open", "id": 1, "options": opening() }).to_string());
    let batch: Json = serde_json::from_str(&next.next().unwrap()).unwrap();
    assert_eq!(batch[0].get("error"), None, "{batch}");
    drop((broken, next));
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn a_panic_on_the_sync_thread_delivers_broken_with_its_message_after_releasing_the_database_file() {
    let library = Library::start("panic");
    library.open(1);
    // An event the network thread never sends breaks an internal invariant of the sync thread.
    library
        .handle
        .events
        .send(crate::host::Event::Network(syncline::client::Input::Fired { timer: 1 }))
        .unwrap();
    let batch: Vec<Json> = serde_json::from_str(&library.handle.next().expect("stream ended before broken")).unwrap();
    assert_eq!(
        batch,
        [json!({
            "type": "broken",
            "message": "Syncline sync thread panicked: internal error: entered unreachable code: network thread only delivers socket and request events"
        })]
    );
    // The app may remove or reopen the database as soon as it sees broken.
    crate::remove(&library.directory.join("test.db")).unwrap();
    assert_eq!(library.handle.next(), None);
}
