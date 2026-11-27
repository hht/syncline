//! Establishes a WebSocket connection: resolves addresses, races IPv6 and IPv4 TCP connections, performs the TLS handshake (rustls with ring) and WebSocket handshake synchronously with a per-step timeout (`CONNECT_TIMEOUT` on devices), then switches the stream to non-blocking for the I/O loop.
//! What it should not know: how frames are sent and received after connecting.

use crate::race::{FALLBACK_DELAY, race};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, StreamOwned};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tungstenite::client::IntoClientRequest;
use tungstenite::{HandshakeError, WebSocket};

/// Connection failure: either the address itself is invalid (reconnecting will not help) or the remote endpoint could not be reached (network, TLS, or handshake rejection)
pub(in crate::socket) enum Unconnected {
    Invalid(String),
    Unreachable(String),
}

/// Maximum duration for each of TCP connect, TLS handshake, and WebSocket handshake, so none of them holds the connect thread indefinitely. Address resolution has no timeout: it blocks until the system resolver gives up, while the deadline the core schedules for the first incoming message reconnects meanwhile
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Parsed connection target: handshake request, host, port, and whether TLS is used
struct Target {
    request: tungstenite::handshake::client::Request,
    host: String,
    port: u16,
    secure: bool,
}

/// Parses the target URL: invalid URLs (non-ws/wss scheme, missing host, or subprotocols that cannot fit in a header) cannot succeed on retry
fn target(url: &str, protocols: &[String]) -> Result<Target, String> {
    let mut request = url.into_client_request().map_err(|error| error.to_string())?;
    if !protocols.is_empty() {
        let value = protocols
            .join(", ")
            .parse()
            .map_err(|_| "subprotocol contains characters invalid in an HTTP header".to_owned())?;
        request.headers_mut().insert("Sec-WebSocket-Protocol", value);
    }
    let uri = request.uri();
    let secure = match uri.scheme_str() {
        Some("wss") => true,
        Some("ws") => false,
        _ => return Err(format!("not a WebSocket URL: {url}")),
    };
    let host = uri.host().ok_or_else(|| format!("URL has no host: {url}"))?;
    // IPv6 literals in URLs are enclosed in brackets, which neither DNS resolution nor TLS server name validation accepts
    let host = host.trim_start_matches('[').trim_end_matches(']').to_owned();
    let port = uri.port_u16().unwrap_or(if secure { 443 } else { 80 });
    Ok(Target {
        request,
        host,
        port,
        secure,
    })
}

/// Connects and completes the handshake (blocking, up to `timeout` per step), then switches the socket to non-blocking mode
pub(super) fn connect(
    url: &str,
    protocols: &[String],
    tls: &Arc<ClientConfig>,
    timeout: Duration,
) -> Result<WebSocket<Stream>, Unconnected> {
    let Target {
        request,
        host,
        port,
        secure,
    } = target(url, protocols).map_err(Unconnected::Invalid)?;
    let stream = if secure {
        let name = ServerName::try_from(host.clone()).map_err(|error| Unconnected::Invalid(error.to_string()))?;
        let tls = ClientConnection::new(tls.clone(), name).map_err(|error| Unconnected::Invalid(error.to_string()))?;
        Stream::Tls(Box::new(StreamOwned::new(
            tls,
            self::tcp(&host, port, timeout).map_err(Unconnected::Unreachable)?,
        )))
    } else {
        Stream::Plain(self::tcp(&host, port, timeout).map_err(Unconnected::Unreachable)?)
    };
    let (ws, _) = tungstenite::client(request, stream).map_err(|error| {
        Unconnected::Unreachable(match error {
            HandshakeError::Interrupted(_) => format!("handshake timed out ({timeout:?})"),
            HandshakeError::Failure(error) => error.to_string(),
        })
    })?;
    let tcp = ws.get_ref().tcp();
    tcp.set_read_timeout(None)
        .and_then(|()| tcp.set_write_timeout(None))
        .and_then(|()| tcp.set_nonblocking(true))
        .map_err(|error| Unconnected::Unreachable(error.to_string()))?;
    Ok(ws)
}

/// Connects to one of the resolved addresses within `timeout` (racing address families; see [`race`]) and gives each read and write
/// of the handshakes that follow the same `timeout`
fn tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addresses: Vec<SocketAddr> = (host, port).to_socket_addrs().map_err(|error| error.to_string())?.collect();
    let tcp = race(addresses, Instant::now() + timeout, FALLBACK_DELAY, |address, share| {
        TcpStream::connect_timeout(&address, share)
    })
    .map_err(|error| error.map(|error| error.to_string()).unwrap_or_default())?;
    tcp.set_nodelay(true)
        .and_then(|()| tcp.set_read_timeout(Some(timeout)))
        .and_then(|()| tcp.set_write_timeout(Some(timeout)))
        .map_err(|error| error.to_string())?;
    Ok(tcp)
}

pub enum Stream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Stream {
    pub(super) fn tcp(&self) -> &TcpStream {
        match self {
            Stream::Plain(tcp) => tcp,
            Stream::Tls(tls) => tls.get_ref(),
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(tcp) => tcp.read(buf),
            Stream::Tls(tls) => tls.read(buf),
        }
    }
}

impl Write for Stream {
    /// Over TLS, rustls accepts nothing once 64 KiB of records are unsent, which happens only after the socket would block;
    /// tungstenite takes 0 for a reset connection, so this reports `WouldBlock`.
    /// @see <https://docs.rs/rustls/0.23.46/rustls/struct.ConnectionCommon.html#method.set_buffer_limit>
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(tcp) => tcp.write(buf),
            Stream::Tls(tls) => match tls.write(buf)? {
                0 => Err(ErrorKind::WouldBlock.into()),
                written => Ok(written),
            },
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Stream::Plain(tcp) => tcp.flush(),
            Stream::Tls(tls) => tls.flush(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Starts a server that accepts one connection and never answers, keeping it open until the device closes it (closing it
    /// after a hang fails a device still waiting instead of hanging the test); returns its port.
    fn silent() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(crate::HANG)).unwrap();
            let mut heard = [0; 1024];
            while matches!(stream.read(&mut heard), Ok(read) if read > 0) {}
        });
        port
    }

    #[test]
    fn a_server_silent_during_the_tls_or_websocket_handshake_fails_the_connection_once_the_timeout_passes() {
        let network = crate::socket::Network::new();
        let timeout = Duration::from_millis(300);
        for scheme in ["ws", "wss"] {
            let started = Instant::now();
            let Err(Unconnected::Unreachable(reason)) =
                connect(&format!("{scheme}://127.0.0.1:{}/sync", silent()), &[], &network.tls, timeout)
            else {
                panic!("{scheme}: expected the server to be unreachable")
            };
            assert_eq!(reason, "handshake timed out (300ms)", "{scheme}");
            let elapsed = started.elapsed();
            // Not CONNECT_TIMEOUT's 30 s.
            assert!(elapsed >= timeout && elapsed < crate::HANG, "{scheme}: {elapsed:?}");
        }
        assert_eq!(format!("{CONNECT_TIMEOUT:?}"), "30s");
    }
}
