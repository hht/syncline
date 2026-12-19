//! WebSocket tests over TLS against a local server presenting a test certificate: verifies certificate verification and that
//! large messages and records the socket cannot take yet still flow.

use super::{next, open_at, server_over};
use crate::socket::Network;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, ServerConfig, ServerConnection, SignatureScheme, StreamOwned};
use std::io::Write;
use std::net::TcpStream;
use std::sync::Arc;
use std::sync::mpsc::channel;
use syncline::client::Input;

// A test root and a leaf it issued for IP address 127.0.0.1, both P-256 and valid for 100 years, generated once with openssl.
const ROOT: &[u8] = include_bytes!("../tls/root.der");
const LEAF: &[u8] = include_bytes!("../tls/leaf.der");
const LEAF_KEY: &[u8] = include_bytes!("../tls/leaf.key.der");

fn ring() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Wraps an accepted connection in TLS presenting the test leaf; the handshake runs on the first read or write.
fn tls(tcp: TcpStream) -> StreamOwned<ServerConnection, TcpStream> {
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(LEAF_KEY.to_vec()));
    let config = ServerConfig::builder_with_provider(ring())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![CertificateDer::from(LEAF.to_vec())], key)
        .unwrap();
    StreamOwned::new(ServerConnection::new(Arc::new(config)).unwrap(), tcp)
}

/// A network trusting only the test root, standing in for a device whose trusted roots include the server's.
fn trusting() -> Network {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(ROOT.to_vec())).unwrap();
    let config = ClientConfig::builder_with_provider(ring())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Network { tls: Arc::new(config) }
}

#[test]
fn a_server_whose_certificate_the_device_does_not_trust_gets_an_abnormal_close_and_never_the_token() {
    let (port, seen) = server_over(tls, |_| panic!("handshake must fail"));
    let (sender, events) = channel();
    let _socket = open_at(&format!("wss://127.0.0.1:{port}/sync"), sender, &Network::new());
    assert!(matches!(next(&events), Input::Closed { socket: 7, code: 1006, reason } if reason.contains("certificate")));
    // The server ended without receiving the upgrade request carrying the token.
    assert!(matches!(
        seen.recv_timeout(crate::HANG),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
    ));
}

#[test]
fn over_tls_messages_larger_than_the_socket_and_tls_buffers_flow_both_ways_while_the_peer_echoes_them() {
    const COUNT: usize = 4;
    let (port, _) = server_over(tls, |ws| {
        for _ in 0..COUNT {
            let message = ws.read().unwrap();
            ws.send(message).unwrap();
        }
        while ws.read().is_ok() {}
    });
    let (sender, events) = channel();
    let socket = open_at(&format!("wss://127.0.0.1:{port}/sync"), sender, &trusting());
    assert!(matches!(next(&events), Input::Opened { socket: 7 }));
    let sent: Vec<String> = (0..COUNT).map(|index| index.to_string().repeat(1 << 20)).collect();
    // Queued at once: the device is still writing, blocked, when the echoes start arriving.
    for message in &sent {
        socket.send(message.clone());
    }
    for message in &sent {
        assert!(matches!(next(&events), Input::Message { socket: 7, data } if data == *message));
    }
}

#[test]
fn over_tls_flushing_reports_records_the_socket_cannot_take_yet_so_the_thread_waits_to_write_them() {
    let (release, released) = channel::<()>();
    let (port, _) = server_over(tls, move |ws| {
        // Reads nothing until released, or until the test ends without releasing it, so the device's socket fills up.
        let _ = released.recv();
        while ws.read().is_ok() {}
    });
    let url = format!("wss://127.0.0.1:{port}/sync");
    let Ok(mut ws) = crate::socket::connect::connect(&url, &["syncline".to_owned()], &trusting().tls, crate::HANG) else {
        panic!("the device did not connect");
    };
    let stream = ws.get_mut();
    // Written beneath the WebSocket framing until the stream takes no more: the socket is full and rustls holds unsent records. The
    // kernel may still move bytes on to the peer's receive buffer, which grows, so a flush can find room; the peer reads nothing, so
    // refilling the stream runs the buffers out within a bounded number of rounds.
    let flushed = (0..1000).find_map(|_| {
        let error = loop {
            if let Err(error) = stream.write(&[b'x'; 16 << 10]) {
                break error;
            }
        };
        assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
        stream.flush().err()
    });
    assert_eq!(flushed.map(|error| error.kind()), Some(std::io::ErrorKind::WouldBlock));
    release.send(()).unwrap();
}

/// Stands in for a bug in the TLS library: panics verifying the server's certificate, on the socket's thread.
#[derive(Debug)]
struct Panicking;

impl ServerCertVerifier for Panicking {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        panic!("verifier bug");
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        panic!("the certificate is never verified");
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.verify_tls12_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        ring().signature_verification_algorithms.supported_schemes()
    }
}

#[test]
fn a_panic_on_the_socket_thread_closes_the_connection_abnormally_instead_of_waiting_for_the_heartbeat() {
    let (port, _) = server_over(tls, |_| panic!("handshake must fail"));
    let mut config = ClientConfig::builder_with_provider(ring())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(RootCertStore::empty())
        .with_no_client_auth();
    config.dangerous().set_certificate_verifier(Arc::new(Panicking));
    let (sender, events) = channel();
    let _socket = open_at(&format!("wss://127.0.0.1:{port}/sync"), sender, &Network { tls: Arc::new(config) });
    assert!(matches!(
        next(&events),
        Input::Closed { socket: 7, code: 1006, reason } if reason == "WebSocket thread panicked: verifier bug"
    ));
}
