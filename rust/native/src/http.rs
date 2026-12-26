//! HTTP pulls: spawns a thread per request, sends synchronously, and delivers results to the sync thread: a failed status with its
//! body, or a successful response's answers (frames: each a 4-byte big-endian length and a gzip member) one at a time, the next read
//! only when the core asks.
//! The sync thread discards results of aborted requests; aborting a request ends its thread, closing the connection, once the thread
//! next waits to read on, or ends: what it is receiving when the request is aborted (the response through its first frame, a whole
//! body that is not frames, or the frame being read) is received first.
//! `timeout_per_read` triggers failure when no data arrives within the deadline (resetting timer on each socket read, matching web streaming timeouts).
//! Address resolution and connect timeouts share this duration (resolution is otherwise unbounded, and no core deadline covers a pull). HTTP 4xx and 5xx deliver status code and body normally (interpreted by sync core).
//! TLS uses ureq rustls (ring); certificates use the platform verifier on Apple platforms and bundled `WebPki` elsewhere.
//! Requests send `Accept-Encoding: gzip` and responses are decompressed automatically; each frame of answers is compressed alone.
//! What it should not know: request payload schemas or retry backoff strategies.
//! @see <https://docs.rs/ureq/3.5.0/ureq/config/struct.ConfigBuilder.html#method.timeout_per_read>
//! @see <https://docs.rs/ureq/3.5.0/ureq/config/struct.ConfigBuilder.html#method.timeout_resolve>

use crate::host::{Event, panic_message};
use crate::race::{FALLBACK_DELAY, race};
use std::collections::HashMap;
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{Receiver, Sender};
use std::time::Duration;
use std::time::Instant;
use syncline::client::Input;
use ureq::unversioned::resolver::{DefaultResolver, Resolver};
use ureq::unversioned::transport::{
    ConnectProxyConnector, ConnectionDetails, Connector, Either, NextTimeout, RustlsConnector, TcpConnector, Transport,
};

/// Maximum size in bytes of a failed status's body, and of a frame's member and the answer it holds (`frameBytes`): pull chunks
/// accumulate up to 1,000,000 characters before stopping (~3 MB UTF-8), plus the final row crossing the threshold: Durable Object max row
/// size is 2 MB, which worst-case escapes up to 6x (~12 MB), totaling ~15 MB. Allocated 32 MiB (2x margin) to accommodate chunk
/// metadata. A successful body holds any number of frames, so it has no limit of its own.
/// @see <https://docs.rs/ureq/3.5.0/ureq/struct.Body.html>
const BODY_BYTES: u64 = 32 << 20;

/// Content type of a body of frames (`framesType`).
const FRAMES_TYPE: &str = "application/octet-stream";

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

/// Runs `request` on its own thread, delivering what it gets to `events`; after each answer the thread waits on `reads` to read the
/// next, and ends once `reads` is dropped.
pub fn fetch(agent: &ureq::Agent, request: Request, reads: Receiver<()>, events: Sender<Event>) {
    let agent = agent.clone();
    let id = request.id;
    let refused = events.clone();
    let thread = move || {
        let deliver = |input| events.send(Event::Network(input)).is_ok();
        // A panic (a bug in the HTTP or TLS library) fails the pull: no core deadline covers it, so it would otherwise wait for ever
        let ended = catch_unwind(AssertUnwindSafe(|| answer(&agent, request, &reads, &deliver)));
        let failed = match ended {
            Ok(Ok(())) => return,
            Ok(Err(error)) => error.to_string(),
            Err(panic) => format!("HTTP pull panicked: {}", panic_message(panic.as_ref())),
        };
        deliver(Input::Failed { id, error: failed });
    };
    // As a request that fails on its thread: the core retries it after backoff.
    if let Err(error) = crate::spawn("syncline-fetch", thread) {
        let error = format!("cannot start an HTTP thread: {error}");
        let _ = refused.send(Event::Network(Input::Failed { id, error }));
    }
}

/// Sends `request` and delivers each answer of a response of frames as `reads` asks for it, then its end, or any other response's status
/// and body (a successful one followed by its end the same way); stops early once a delivery or `reads` finds the sync thread gone or the
/// request aborted.
fn answer(agent: &ureq::Agent, request: Request, reads: &Receiver<()>, deliver: &impl Fn(Input) -> bool) -> Result<(), ureq::Error> {
    let id = request.id;
    let mut response = send(agent, request)?;
    let status = response.status().as_u16();
    // Anything but frames (a failed status, or a sign-in form some proxy answers with) is handed over as is, for the core to refuse; a
    // successful one is the response's only answer
    let framed = response.headers().get("content-type").is_some_and(|value| value == FRAMES_TYPE);
    if status != 200 || !framed {
        // Limit decompressed body size to prevent memory exhaustion from zip bombs.
        let mut text = String::new();
        let body = response.body_mut().with_config().limit(BODY_BYTES).reader();
        body.take(BODY_BYTES + 1).read_to_string(&mut text)?;
        if text.len() as u64 > BODY_BYTES {
            return Err(ureq::Error::BodyExceedsLimit(BODY_BYTES));
        }
        if deliver(Input::Response {
            request: id,
            status,
            body: text,
        }) && status == 200
            && reads.recv().is_ok()
        {
            deliver(Input::Ended { request: id });
        }
        return Ok(());
    }
    let mut body = response.body_mut().with_config().limit(u64::MAX).reader();
    loop {
        let Some(text) = next_answer(&mut body)? else {
            deliver(Input::Ended { request: id });
            return Ok(());
        };
        if !deliver(Input::Response {
            request: id,
            status,
            body: text,
        }) || reads.recv().is_err()
        {
            return Ok(());
        }
    }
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
) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
    if method == Some("POST") {
        let mut request = agent.post(&url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        request.send(body.unwrap_or_default())
    } else {
        let mut request = agent.get(&url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        request.call()
    }
}

/// Reads the next frame of a successful body: its answer, or `None` when the body ends between frames. Fails when the body ends inside
/// a frame, or when a frame's member, or the text it holds, passes `BODY_BYTES`, is not exactly one gzip member, or is not UTF-8.
fn next_answer(body: &mut impl Read) -> std::io::Result<Option<String>> {
    let mut length = [0; 4];
    let mut first = 0;
    while first == 0 {
        match body.read(&mut length[..1]) {
            Ok(0) => return Ok(None),
            Ok(read) => first = read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    body.read_exact(&mut length[1..]).map_err(cut)?;
    let length = u64::from(u32::from_be_bytes(length));
    if length > BODY_BYTES {
        return Err(std::io::Error::other(format!(
            "pull answer frame of {length} bytes exceeds {BODY_BYTES}"
        )));
    }
    let mut decoder = flate2::bufread::GzDecoder::new(std::io::BufReader::new(body.take(length)));
    let mut text = String::new();
    (&mut decoder).take(BODY_BYTES + 1).read_to_string(&mut text).map_err(cut)?;
    if text.len() as u64 > BODY_BYTES {
        return Err(std::io::Error::other(format!(
            "pull answer frame holds more than {BODY_BYTES} bytes of text"
        )));
    }
    // A member ending before its frame does leaves bytes unread, buffered or not
    let rest = decoder.into_inner();
    if !rest.buffer().is_empty() || rest.get_ref().limit() > 0 {
        return Err(std::io::Error::other("pull answer frame holds more than its gzip member"));
    }
    Ok(Some(text))
}

/// The error of a body that ended inside a frame.
fn cut(error: std::io::Error) -> std::io::Error {
    if error.kind() == std::io::ErrorKind::UnexpectedEof {
        std::io::Error::other("pull answer ended inside a frame")
    } else {
        error
    }
}

#[cfg(test)]
mod tests;
