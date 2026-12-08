//! How a pull's HTTP request reaches the cloud: connecting, falling back across address families, and failing on a stall or a panic.

use super::*;
use std::io::Write;

/// What the device hands the core: an answer, or a failed status and its body; or the end of a response.
#[derive(Debug, PartialEq)]
enum Got {
    Answer(u16, String),
    Ended,
}

/// What the device made of a GET: what it handed the core, reading on after each answer `reads` times, and the error that ended it.
type Fetched = (Vec<Got>, Result<(), ureq::Error>);

/// Starts an ephemeral local HTTP server at `bind`: receives one request and lets `respond` answer it; returns what the device made
/// of a GET with the agent `agent` builds for the server's address, reading on after each answer `reads` times, and the request's
/// lowercase headers.
fn served(
    agent: impl FnOnce(std::net::SocketAddr) -> ureq::Agent,
    bind: &str,
    reads: usize,
    respond: impl FnOnce(&mut std::net::TcpStream) + Send + 'static,
) -> (Fetched, String) {
    let listener = std::net::TcpListener::bind(bind).unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        // Fails the test, instead of waiting for ever, when the device never connects.
        listener.set_nonblocking(true).unwrap();
        let started = std::time::Instant::now();
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(_) if started.elapsed() < crate::HANG => std::thread::sleep(Duration::from_millis(10)),
                Err(error) => panic!("the device never connected: {error}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        let mut request = [0; 1024];
        let read = stream.read(&mut request).unwrap();
        respond(&mut stream);
        String::from_utf8_lossy(&request[..read]).to_lowercase()
    });
    let request = Request {
        id: 1,
        url: format!("http://{address}/pull"),
        method: None,
        headers: HashMap::new(),
        body: None,
    };
    let (asks, read) = std::sync::mpsc::channel();
    for _ in 0..reads {
        asks.send(()).unwrap();
    }
    drop(asks);
    let got = std::cell::RefCell::new(Vec::new());
    let result = answer(&agent(address), request, &read, &|input| {
        got.borrow_mut().push(match input {
            Input::Response { status, body, .. } => Got::Answer(status, body),
            Input::Ended { .. } => Got::Ended,
            _ => unreachable!("a pull delivers only responses and their end"),
        });
        true
    });
    ((got.into_inner(), result), server.join().unwrap())
}

/// What the device made of a server replying with `response`, reading every answer, and the request's lowercase headers.
fn fetched(response: Vec<u8>) -> (Fetched, String) {
    served(
        |_| agent(),
        "127.0.0.1:0",
        usize::MAX >> 48,
        move |stream| stream.write_all(&response).unwrap(),
    )
}

/// A frame holding `text` compressed as one gzip member.
fn frame(text: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    encoder.write_all(text).unwrap();
    let member = encoder.finish().unwrap();
    let mut framed = u32::try_from(member.len()).unwrap().to_be_bytes().to_vec();
    framed.extend(member);
    framed
}

/// A successful response of `body`, frames or a part of them.
fn framed(body: &[u8]) -> Vec<u8> {
    let mut response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {FRAMES_TYPE}\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    response.extend(body);
    response
}

/// An address whose connects never complete while the returned guard lives. macOS since 26 answers connection requests to a full
/// listener queue with SYN cookies, so a connect there completes or is reset at once; there it is a loopback address no interface
/// holds, which drops what is sent to it. Linux drops connection requests to a full accept queue: there it is a listener that never
/// accepts, its queue cut to one and filled.
/// @see <https://github.com/apple-oss-distributions/xnu/blob/xnu-12377.121.6/bsd/netinet/tcp_var.h#L932-L939>
/// @see <https://github.com/torvalds/linux/blob/v6.8/net/ipv4/tcp_input.c#L7121-L7124>
#[cfg(target_os = "macos")]
fn unanswered() -> (std::net::SocketAddr, impl Sized) {
    let address = "127.0.0.2:9".parse().unwrap();
    // A machine giving the address to an interface would answer it
    let answer = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500));
    assert!(
        answer.as_ref().is_err_and(|error| error.kind() == std::io::ErrorKind::TimedOut),
        "{address} answers: {answer:?}"
    );
    (address, ())
}

#[cfg(not(target_os = "macos"))]
fn unanswered() -> (std::net::SocketAddr, impl Sized) {
    use std::os::fd::AsRawFd;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    // Listening again sets the queue's length, which std leaves at its default.
    #[expect(unsafe_code, reason = "listen on a socket the listener keeps open for the call")]
    let listening = unsafe { libc::listen(listener.as_raw_fd(), 1) };
    assert_eq!(listening, 0);
    let mut queued = Vec::new();
    for _ in 0..16 {
        match std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
            Ok(stream) => queued.push(stream),
            Err(_) => return (address, (listener, queued)),
        }
    }
    panic!("the listener's queue never filled");
}

/// Resolves every host to `addresses`, in order; given none, panics, as a bug in a resolver would.
#[derive(Debug)]
struct Resolved(Vec<std::net::SocketAddr>);

impl Resolver for Resolved {
    fn resolve(
        &self,
        _: &ureq::http::Uri,
        _: &ureq::config::Config,
        _: NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        assert!(!self.0.is_empty(), "resolver bug");
        let mut resolved = self.empty();
        for address in &self.0 {
            resolved.push(*address);
        }
        Ok(resolved)
    }
}

#[test]
fn a_pull_whose_first_address_never_answers_connects_to_the_other_family_after_the_fallback_delay() {
    let (unanswered, _guard) = unanswered();
    let started = std::time::Instant::now();
    let ((got, result), _) = served(
        |live| failing_after(Duration::from_secs(30), Resolved(vec![unanswered, live])),
        "[::1]:0",
        0,
        |stream| stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").unwrap(),
    );
    assert_eq!((got, result.unwrap()), (vec![Got::Answer(200, "ok".to_owned())], ()));
    // The other address is tried once the first has gone unanswered for the fallback delay; waiting it out would take its 30 s.
    let elapsed = started.elapsed();
    assert!(elapsed >= FALLBACK_DELAY && elapsed < crate::HANG, "{elapsed:?}");
}

// A pull's thread panicking would otherwise answer nothing, and the space would wait for that pull for ever
#[test]
fn a_pull_whose_thread_panics_fails() {
    let (sender, receiver) = std::sync::mpsc::channel();
    let request = Request {
        id: 7,
        url: "http://sync.test/pull".to_owned(),
        method: None,
        headers: HashMap::new(),
        body: None,
    };
    let (_asks, reads) = std::sync::mpsc::channel();
    fetch(
        &failing_after(Duration::from_secs(30), Resolved(Vec::new())),
        request,
        reads,
        sender,
    );
    match receiver.recv_timeout(crate::HANG).unwrap() {
        Event::Network(Input::Failed { id, error }) => assert_eq!((id, error.as_str()), (7, "HTTP pull panicked: resolver bug")),
        _ => panic!("expected the pull to fail"),
    }
}

#[test]
fn resolving_and_connecting_fail_after_the_receive_timeout() {
    let timeouts = agent().config().timeouts();
    assert_eq!(
        (timeouts.resolve, timeouts.connect),
        (Some(Duration::from_secs(30)), Some(Duration::from_secs(30)))
    );
}

#[test]
fn a_response_that_stops_arriving_mid_body_fails_once_a_read_waits_longer_than_the_stall_time() {
    let stall = Duration::from_millis(300);
    let started = std::time::Instant::now();
    let ((got, result), _) = served(
        |_| failing_after(stall, DefaultResolver::default()),
        "127.0.0.1:0",
        0,
        |stream| {
            // Under load the device may have given up before this is written.
            let response = framed(&frame(b"{}"));
            let _ = stream.write_all(&response[..response.len() - 3]);
            // Keeps the connection open, sending nothing more, until the device gives up and closes it; closing it after a hang
            // fails a device still waiting instead of hanging the test.
            stream.set_read_timeout(Some(crate::HANG)).unwrap();
            let _ = stream.read(&mut [0; 64]);
        },
    );
    assert!(
        got.is_empty() && matches!(result, Err(ureq::Error::Timeout(ureq::Timeout::PerRead))),
        "{got:?} {result:?}"
    );
    let elapsed = started.elapsed();
    // Not the default per-read timeout's 30 s.
    assert!(elapsed >= stall && elapsed < crate::HANG, "{elapsed:?}");
    assert_eq!(agent().config().timeout_per_read(), Some(Duration::from_secs(30)));
}

mod answers;
