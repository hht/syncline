//! HTTP pulls: spawns a thread per request, sends synchronously, reads body to completion, and delivers result to sync thread.
//! The sync thread discards results of aborted requests.
//! `timeout_per_read` triggers failure when no data arrives within the deadline (resetting timer on each socket read, matching web streaming timeouts).
//! Address resolution and connect timeouts share this duration (resolution is otherwise unbounded, and no core deadline covers a pull). HTTP 4xx and 5xx deliver status code and body normally (interpreted by sync core).
//! TLS uses ureq rustls (ring); certificates use the platform verifier on Apple platforms and bundled `WebPki` elsewhere.
//! Requests send `Accept-Encoding: gzip` and responses are decompressed automatically.
//! What it should not know: request payload schemas or retry backoff strategies.
//! @see <https://docs.rs/ureq/3.5.0/ureq/config/struct.ConfigBuilder.html#method.timeout_per_read>
//! @see <https://docs.rs/ureq/3.5.0/ureq/config/struct.ConfigBuilder.html#method.timeout_resolve>

use crate::host::{Event, panic_message};
use crate::race::{FALLBACK_DELAY, race};
use std::collections::HashMap;
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::Sender;
use std::time::Duration;
use std::time::Instant;
use syncline::client::Input;
use ureq::unversioned::resolver::{DefaultResolver, Resolver};
use ureq::unversioned::transport::{
    ConnectProxyConnector, ConnectionDetails, Connector, Either, NextTimeout, RustlsConnector, TcpConnector, Transport,
};

/// Maximum response body size in bytes (ureq default is 10 MiB): pull chunks accumulate up to 1,000,000 characters before stopping (~3 MB UTF-8),
/// plus the final row crossing the threshold: Durable Object max row size is 2 MB, which worst-case escapes up to 6x (~12 MB), totaling ~15 MB.
/// Allocated 32 MiB (2x margin) to accommodate chunk metadata. Both wire bytes and decompressed bytes enforce this limit.
/// @see <https://docs.rs/ureq/3.5.0/ureq/struct.Body.html>
const BODY_BYTES: u64 = 32 << 20;

pub struct Request {
    pub id: u32,
    pub url: String,
    pub method: Option<&'static str>,
    pub headers: HashMap<&'static str, String>,
    pub body: Option<String>,
}

pub fn agent() -> ureq::Agent {
    // Failure deadline when no data arrives, matching message receive and token request timeouts.
    failing_after(
        Duration::from_secs_f64(syncline::limits::RECEIVE_TIMEOUT / 1000.0),
        DefaultResolver::default(),
    )
}

/// An agent whose requests fail once resolving, connecting, or a single read or write takes longer than `stall`.
fn failing_after(stall: Duration, resolver: impl Resolver) -> ureq::Agent {
    let stall = Some(stall);
    #[cfg(target_vendor = "apple")]
    let roots = ureq::tls::RootCerts::PlatformVerifier;
    #[cfg(not(target_vendor = "apple"))]
    let roots = ureq::tls::RootCerts::WebPki;
    let config = ureq::Agent::config_builder()
        .tls_config(ureq::tls::TlsConfig::builder().root_certs(roots).build())
        .http_status_as_error(false)
        .timeout_resolve(stall)
        .timeout_connect(stall)
        .timeout_per_read(stall)
        .timeout_per_write(stall)
        .build();
    let connector = ConnectProxyConnector::default().chain(Racing).chain(RustlsConnector::default());
    ureq::Agent::with_parts(config, connector, resolver)
}

/// Connects to a host's addresses as WebSocket connections do, racing the address families ([`race`]): ureq tries them one after
/// another, so a network that silently drops the first address's family holds each new pull through most of the connect timeout.
/// Each attempt is ureq's own TCP connection to one address; a CONNECT proxy, which ureq connects before, is kept as is.
/// @see <https://github.com/algesten/ureq/blob/3.5.1/src/unversioned/transport/mod.rs> (`DefaultConnector`, which this replaces the
/// `TcpConnector` of)
#[derive(Debug)]
struct Racing;

impl<In: Transport> Connector<In> for Racing {
    type Out = Either<In, <TcpConnector as Connector>::Out>;

    fn connect(&self, details: &ConnectionDetails, chained: Option<In>) -> Result<Option<Self::Out>, ureq::Error> {
        if let Some(proxied) = chained {
            return Ok(Some(Either::A(proxied)));
        }
        // The connect timeout runs from `details.now`, as ureq's own connector counts it; the agent always sets one (`failing_after`),
        // so the deadline is exact.
        let deadline = match details.now + details.timeout.after {
            ureq::unversioned::transport::time::Instant::Exact(at) => at,
            _ => Instant::now(),
        };
        let reason = details.timeout.reason;
        let (uri, config, request_level) = (details.uri.clone(), details.config.clone(), details.request_level);
        let (current_time, run_connector, register_shutdown) = (
            details.current_time.clone(),
            details.run_connector.clone(),
            details.register_shutdown.clone(),
        );
        let connect = move |address, share: Duration| {
            let resolver = DefaultResolver::default();
            let mut addrs = resolver.empty();
            addrs.push(address);
            let one = ConnectionDetails {
                uri: &uri,
                addrs,
                config: &config,
                request_level,
                resolver: &resolver,
                now: current_time(),
                timeout: NextTimeout {
                    after: share.into(),
                    reason,
                    per_read: None,
                    per_write: None,
                },
                current_time: current_time.clone(),
                run_connector: run_connector.clone(),
                register_shutdown: register_shutdown.clone(),
            };
            TcpConnector::default().connect(&one, None::<()>)
        };
        // With no address tried, ureq reports what its own connector does.
        let connected = race(details.addrs.to_vec(), deadline, FALLBACK_DELAY, connect).map_err(|error| {
            error.unwrap_or_else(|| ureq::Error::Io(std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "Connection refused")))
        })?;
        Ok(connected.map(Either::B))
    }
}

pub fn fetch(agent: &ureq::Agent, request: Request, events: Sender<Event>) {
    let agent = agent.clone();
    let id = request.id;
    let thread = move || {
        // A panic (a bug in the HTTP or TLS library) fails the pull: no core deadline covers it, so it would otherwise wait for ever
        let input = match catch_unwind(AssertUnwindSafe(|| send(&agent, request))) {
            Ok(Ok((status, body))) => Input::Response { request: id, status, body },
            Ok(Err(error)) => Input::Failed {
                id,
                error: error.to_string(),
            },
            Err(panic) => Input::Failed {
                id,
                error: format!("HTTP pull panicked: {}", panic_message(panic.as_ref())),
            },
        };
        let _ = events.send(Event::Network(input));
    };
    std::thread::Builder::new()
        .name("syncline-fetch".to_owned())
        .spawn(thread)
        .expect("failed to spawn HTTP fetch thread");
}

fn send(
    agent: &ureq::Agent,
    Request {
        url,
        method,
        headers,
        body,
        ..
    }: Request,
) -> Result<(u16, String), ureq::Error> {
    let mut response = if method == Some("POST") {
        let mut request = agent.post(&url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        request.send(body.unwrap_or_default())?
    } else {
        let mut request = agent.get(&url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        request.call()?
    };
    let status = response.status().as_u16();
    // Limit decompressed body size to prevent memory exhaustion from zip bombs.
    let mut text = String::new();
    let body = response.body_mut().with_config().limit(BODY_BYTES).reader();
    body.take(BODY_BYTES + 1).read_to_string(&mut text)?;
    if text.len() as u64 > BODY_BYTES {
        return Err(ureq::Error::BodyExceedsLimit(BODY_BYTES));
    }
    Ok((status, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// Starts an ephemeral local HTTP server at `bind`: receives one request and lets `respond` answer it; returns the GET result of
    /// the agent `agent` builds for the server's address, and the request's lowercase headers.
    fn served(
        agent: impl FnOnce(std::net::SocketAddr) -> ureq::Agent,
        bind: &str,
        respond: impl FnOnce(&mut std::net::TcpStream) + Send + 'static,
    ) -> (Result<(u16, String), ureq::Error>, String) {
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
        let result = send(&agent(address), request);
        (result, server.join().unwrap())
    }

    /// The device's GET result for a server replying with `response`, and the request's lowercase headers.
    fn fetched(response: Vec<u8>) -> (Result<(u16, String), ureq::Error>, String) {
        served(|_| agent(), "127.0.0.1:0", move |stream| stream.write_all(&response).unwrap())
    }

    /// An address whose connects never complete while the returned guard lives. macOS since 26 answers connection requests to a full
    /// listener queue with SYN cookies, so a connect there completes or is reset at once; there it is a loopback address no interface
    /// holds, which drops what is sent to it. Linux drops connection requests to a full accept queue: there it is a listener that
    /// never accepts, its queue cut to one and filled.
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
        let (result, _) = served(
            |live| failing_after(Duration::from_secs(30), Resolved(vec![unanswered, live])),
            "[::1]:0",
            |stream| stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").unwrap(),
        );
        assert_eq!(result.unwrap(), (200, "ok".to_owned()));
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
        fetch(&failing_after(Duration::from_secs(30), Resolved(Vec::new())), request, sender);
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
        let (result, _) = served(
            |_| failing_after(stall, DefaultResolver::default()),
            "127.0.0.1:0",
            |stream| {
                // Under load the device may have given up before this is written.
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf");
                // Keeps the connection open, sending nothing more, until the device gives up and closes it; closing it after a hang
                // fails a device still waiting instead of hanging the test.
                stream.set_read_timeout(Some(crate::HANG)).unwrap();
                let _ = stream.read(&mut [0; 64]);
            },
        );
        assert!(matches!(result, Err(ureq::Error::Timeout(ureq::Timeout::PerRead))), "{result:?}");
        let elapsed = started.elapsed();
        // Not the default per-read timeout's 30 s.
        assert!(elapsed >= stall && elapsed < crate::HANG, "{elapsed:?}");
        assert_eq!(agent().config().timeout_per_read(), Some(Duration::from_secs(30)));
    }

    #[test]
    fn body_above_the_largest_chunk_reads_completely() {
        // The largest chunk is about 15 MB.
        let body = "x".repeat(16 << 20);
        let (result, _) = fetched(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes());
        let (status, read) = result.unwrap();
        assert_eq!((status, read.len()), (200, body.len()));
    }

    #[test]
    fn request_sends_gzip_and_decompresses_automatically() {
        // gzip compressed `{"changes":[]}` with mtime=0
        let compressed: [u8; 34] = [
            0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0xab, 0x56, 0x4a, 0xce, 0x48, 0xcc, 0x4b, 0x4f, 0x2d, 0x56, 0xb2,
            0x8a, 0x8e, 0xad, 0x05, 0x00, 0xcb, 0xcd, 0x58, 0x53, 0x0e, 0x00, 0x00, 0x00,
        ];
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
            compressed.len()
        )
        .into_bytes();
        response.extend(compressed);
        let (result, head) = fetched(response);
        assert!(head.contains("accept-encoding: gzip"), "{head}");
        assert_eq!(result.unwrap(), (200, r#"{"changes":[]}"#.to_owned()));
    }

    /// The device's GET result for a server replying with `size` bytes of `x`, gzip compressed.
    fn fetched_gzip(size: usize) -> Result<(u16, String), ureq::Error> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        encoder.write_all(&vec![b'x'; size]).unwrap();
        let compressed = encoder.finish().unwrap();
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
            compressed.len()
        )
        .into_bytes();
        response.extend(compressed);
        fetched(response).0
    }

    #[test]
    fn decompressed_body_exceeding_byte_limit_errors_to_prevent_oom() {
        let result = fetched_gzip(32 * 1024 * 1024 + 1);
        assert!(matches!(result, Err(ureq::Error::BodyExceedsLimit(BODY_BYTES))), "{result:?}");
    }

    #[test]
    fn decompressed_body_of_exactly_the_byte_limit_reads_completely() {
        let (status, read) = fetched_gzip(32 * 1024 * 1024).unwrap();
        assert_eq!((status, read.len()), (200, 32 * 1024 * 1024));
    }
}
