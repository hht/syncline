//! Device-side host for iOS and Android: dedicated sync thread per local database (event loop, sync core, timer wakeup),
//! with dedicated threads per WebSocket and HTTP request. The JS thread remains non-blocking, sending calls and receiving
//! responses and notifications via JSON text, mirroring page-worker communication on the web.
//! Inputs from JS are core inputs (`client::Input`) plus open and close calls; outputs delivered back are non-network, non-timer
//! core instructions (replies, modified tables, held writes, sync status, issues, token requests, verification requests),
//! or `broken` on abnormal sync thread termination.
//! Native modules (Swift/Kotlin) call `start` per database, looping on `next` from a dedicated thread to forward instructions
//! to JS, and dropping the handle once `next` returns None, or when that thread cannot start.
//! What this module should not know: sync protocol rules (internal to core) or how JS uses instructions.

mod ffi;
mod files;
mod host;
mod http;
mod outbox;
mod race;
mod random;
mod socket;

#[cfg(any(target_os = "android", clippy))]
mod android;
// On host platforms, JNI code (`android` module) is compiled only under clippy.
#[cfg(not(any(target_os = "android", target_os = "ios", clippy)))]
use jni as _;

pub use files::remove;
use host::{Event, Host};
use outbox::Outbox;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Sender, channel};
use std::thread::JoinHandle;

/// An open local database handle: passes calls to sync thread and retrieves instructions delivered back.
pub struct Handle {
    events: Sender<Event>,
    outbox: Arc<Outbox>,
    thread: Option<JoinHandle<()>>,
}

impl Handle {
    /// Spawns a dedicated sync thread for `path`: database opens upon receiving `open` (queued in FIFO order per file path).
    ///
    /// # Errors
    /// The system refuses the thread, which leaves the file to the next handle.
    pub fn start(path: PathBuf) -> std::io::Result<Handle> {
        Handle::prepared(path, || {})
    }

    /// Like [`Handle::start`], running `prepare` on the sync thread before it sets up: tests make setting up or starting threads fail.
    fn prepared(path: PathBuf, prepare: impl FnOnce() + Send + 'static) -> std::io::Result<Handle> {
        let (events, receiver) = channel();
        let outbox = Arc::new(Outbox::default());
        // Enqueue ticket on JS thread: serializes concurrent opens on the same path in FIFO order.
        // Wakes sync thread when ticket reaches head of queue (ignored if thread already exited).
        let ticket = {
            let events = events.clone();
            files::take(&path, move || {
                let _ = events.send(Event::Turn);
            })
        };
        // Client is constructed and accessed exclusively on this thread, never crossing threads.
        let thread = {
            let (events, outbox) = (events.clone(), outbox.clone());
            move || {
                let delivered = outbox.clone();
                let set_up = || {
                    prepare();
                    Host::new(path, ticket, events, outbox)
                };
                Host::run(set_up, &delivered, &receiver);
            }
        };
        let thread = spawn("syncline", thread)?;
        Ok(Handle {
            events,
            outbox,
            thread: Some(thread),
        })
    }

    /// Sends a call from JS (JSON string); ignored if sync thread has exited (JS handles post-close errors).
    pub fn send(&self, call: String) {
        let _ = self.events.send(Event::Call(call));
    }

    /// Blocks waiting for instructions to deliver back to JS (JSON array, batches coalesced); returns None once closed and drained.
    #[must_use]
    pub fn next(&self) -> Option<String> {
        self.outbox.next()
    }

    /// Shuts down the database without waiting for JS `close` (e.g. fast refresh); `next` drains remaining instructions and returns None.
    pub fn shutdown(&self) {
        let _ = self.events.send(Event::Shutdown);
    }
}

impl Drop for Handle {
    /// Shuts down database and waits for sync thread to join, ensuring the database file is closed before removal.
    fn drop(&mut self) {
        self.shutdown();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Starts a thread named `name` running `body`.
///
/// # Errors
/// The system refuses a thread, as when the process is out of threads or memory.
fn spawn(name: &str, body: impl FnOnce() + Send + 'static) -> std::io::Result<JoinHandle<()>> {
    #[cfg(test)]
    if REFUSED.with_borrow_mut(|refused| refused.pop_if(|next| *next == name).is_some()) {
        return Err(std::io::ErrorKind::WouldBlock.into());
    }
    std::thread::Builder::new().name(name.to_owned()).spawn(body)
}

#[cfg(test)]
thread_local! {
    /// Names of the threads the system refuses the current thread when it next starts them, one attempt each, the last first.
    static REFUSED: std::cell::RefCell<Vec<&'static str>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// How long a test waits for what must happen before failing it as a hang. Never a speed bound, which machine load and the
/// platform stretch: the first certificate verification in a macOS process scans the directory holding the test executable
/// (`CFBundleGetMainBundle` under `SecPolicyCreateSSL`), which took 11 s with 40 processes over 143,000 files in `target/debug/deps`.
/// Below the [`watchdog`]'s 30 s, counted from the test's start, so a wait starting in the test's first 10 s fails with its own
/// message naming what never came; one starting later still fails, by the watchdog.
#[cfg(test)]
const HANG: std::time::Duration = std::time::Duration::from_secs(20);

/// Ends the test process, naming the calling test, unless the returned guard drops within 30 seconds: a wait that never ends,
/// in the test or in a `Drop` that joins a thread, then fails `cargo test` instead of hanging it. Hold the guard where it drops
/// after every handle of the test, such as the last field of a test helper.
#[cfg(test)]
fn watchdog() -> Sender<()> {
    use std::io::Write;
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::Duration;
    const LIMIT: Duration = Duration::from_secs(30);
    // libtest runs each test on a thread named after it.
    let test = std::thread::current().name().unwrap_or("unnamed").to_owned();
    let (guard, disarmed) = channel();
    std::thread::spawn(move || {
        if disarmed.recv_timeout(LIMIT) == Err(RecvTimeoutError::Timeout) {
            // Written to the stderr handle rather than through eprintln!, which libtest captures, and whose capture this exit discards.
            let _ = writeln!(
                std::io::stderr(),
                "test {test} still running after {LIMIT:?}: a wait in it never ends"
            );
            std::process::exit(101);
        }
    });
    guard
}

/// Makes an empty directory for the files of one test of this process, named after `name`, which no other test of the process may
/// use. Emptied first: a test process the watchdog or a kill ends skips its cleanup, leaving its directory to the next process the
/// system gives the same ID.
#[cfg(test)]
fn scratch(name: &str) -> std::path::PathBuf {
    let directory = std::env::temp_dir().join(format!("syncline-{name}-{}", std::process::id()));
    match std::fs::remove_dir_all(&directory) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => panic!("cannot empty {}: {error}", directory.display()),
        _ => {}
    }
    std::fs::create_dir_all(&directory).unwrap();
    directory
}
