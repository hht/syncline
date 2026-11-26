//! WebSocket tests against a local server (tungstenite handshake and frames): verifies send/receive, close codes,
//! and post-close delivery; TLS tests live in [`tls`].

use super::{Network, Socket};
use crate::host::Event;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;
use syncline::client::Input;
use tungstenite::handshake::server::{Request, Response};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, accept_hdr};

mod tls;

/// Spawns a server accepting a single connection; passes it to `serve`, returns its port and received subprotocols channel.
fn server(serve: impl FnOnce(&mut tungstenite::WebSocket<TcpStream>) + Send + 'static) -> (u16, Receiver<String>) {
    server_over(|tcp| tcp, serve)
}

/// Like [`server`], over the stream `wrap` makes of the accepted connection; a failed handshake ends the server without serving.
#[expect(
    clippy::result_large_err,
    reason = "handshake callback error response type is defined by tungstenite"
)]
fn server_over<S: Read + Write + 'static>(
    wrap: impl FnOnce(TcpStream) -> S + Send + 'static,
    serve: impl FnOnce(&mut tungstenite::WebSocket<S>) + Send + 'static,
) -> (u16, Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (protocols, seen) = channel();
    std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let Ok(mut ws) = accept_hdr(wrap(stream), |request: &Request, mut response: Response| {
            let offered = request
                .headers()
                .get("Sec-WebSocket-Protocol")
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned();
            let first = offered.split(", ").next().unwrap().parse().unwrap();
            response.headers_mut().insert("Sec-WebSocket-Protocol", first);
            let _ = protocols.send(offered);
            Ok(response)
        }) else {
            return;
        };
        serve(&mut ws);
    });
    (port, seen)
}

fn next(events: &Receiver<Event>) -> Input {
    match events
        .recv_timeout(Duration::from_secs(5))
        .expect("timed out waiting for event within 5s")
    {
        Event::Network(input) => input,
        _ => panic!("socket only delivers network events"),
    }
}

/// Waits for thread termination: sender half of events channel dropped.
fn ended(events: &Receiver<Event>) {
    assert!(matches!(
        events.recv_timeout(Duration::from_secs(5)),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
    ));
}

/// Opens a connection and awaits the Opened event.
fn opened(port: u16) -> (Socket, Receiver<Event>) {
    let (sender, events) = channel();
    let socket = open(port, sender);
    assert!(matches!(next(&events), Input::Opened { socket: 7 }));
    (socket, events)
}

fn open(port: u16, events: std::sync::mpsc::Sender<Event>) -> Socket {
    open_at(&format!("ws://127.0.0.1:{port}/sync"), events, &Network::new())
}

fn open_at(url: &str, events: std::sync::mpsc::Sender<Event>, network: &Network) -> Socket {
    let protocols = vec!["syncline".to_owned(), "bearer.token".to_owned()];
    Socket::open(7, url.to_owned(), protocols, events, network)
}

#[test]
fn sends_and_receives_text_and_delivers_remote_close_code_and_reason() {
    let (port, seen) = server(|ws| {
        let Message::Text(text) = ws.read().unwrap() else {
            panic!("expected text message")
        };
        ws.send(Message::text(format!("reply: {text}"))).unwrap();
        ws.close(Some(CloseFrame {
            code: CloseCode::Library(4000),
            reason: "pull again".into(),
        }))
        .unwrap();
        while ws.read().is_ok() {}
    });
    let (socket, events) = opened(port);
    assert_eq!(seen.recv().unwrap(), "syncline, bearer.token");
    // Thread is sleeping in poll: outgoing message must wake it.
    socket.send("hello".to_owned());
    assert!(matches!(next(&events), Input::Message { socket: 7, data } if data == "reply: hello"));
    assert!(matches!(next(&events), Input::Closed { socket: 7, code: 4000, reason } if reason == "pull again"));
}

#[test]
fn connection_refusal_yields_abnormal_close_and_invalid_url_yields_failed() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let (sender, events) = channel();
    let _refused = open(port, sender);
    assert!(matches!(next(&events), Input::Closed { socket: 7, code: 1006, reason } if !reason.is_empty()));

    let (sender, events) = channel();
    let _invalid = Socket::open(8, "https://sync.test/space".to_owned(), vec![], sender, &Network::new());
    assert!(matches!(next(&events), Input::Failed { id: 8, error } if error.contains("WebSocket")));
}

#[test]
fn connection_dropped_without_close_frame_yields_abnormal_close() {
    let (port, _) = server(|ws| {
        ws.get_mut().shutdown(std::net::Shutdown::Both).unwrap();
    });
    let (_socket, events) = opened(port);
    assert!(matches!(next(&events), Input::Closed { code: 1006, .. }));
}

/// Opens a connection, ends it with `end`, and expects the server to see it closed and the thread to exit.
fn terminates(end: impl FnOnce(Socket)) {
    let (finished, finish) = channel();
    let (port, _) = server(move |ws| {
        // Peer closed the TCP connection: reads error or connection closed.
        while ws.read().is_ok() {}
        finished.send(()).unwrap();
    });
    let (socket, events) = opened(port);
    end(socket);
    finish
        .recv_timeout(Duration::from_secs(5))
        .expect("connection did not close within 5s");
    ended(&events);
}

#[test]
fn close_terminates_connection_and_exits_thread() {
    terminates(|socket| socket.close());
}

#[test]
fn dropping_the_socket_terminates_connection_and_exits_thread() {
    terminates(drop);
}

#[test]
fn an_idle_connection_waits_without_returning_until_woken_and_then_drains_the_wakeup() {
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;
    // A connection with nothing to read, and a wakeup pipe, both as the socket thread sets them up.
    let (connection, _peer) = UnixStream::pair().unwrap();
    let (mut wake, woken) = UnixStream::pair().unwrap();
    wake.set_nonblocking(true).unwrap();
    woken.set_nonblocking(true).unwrap();
    let woken = Arc::new(woken);
    let (returned, returns) = channel();
    {
        let woken = woken.clone();
        std::thread::spawn(move || {
            super::wait(connection.as_raw_fd(), false, &woken);
            let _ = returned.send(());
        });
    }
    assert!(returns.recv_timeout(Duration::from_millis(200)).is_err(), "returned while idle");
    wake.write_all(&[1, 1, 1]).unwrap();
    returns.recv_timeout(Duration::from_secs(5)).expect("not woken within 5s");
    assert_eq!((&mut &*woken).read(&mut [0; 8]).unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

/// iOS host processes do not ignore SIGPIPE by default: sync thread waking socket after thread termination
/// must not kill the process when writing to a closed wakeup pipe.
#[test]
#[expect(unsafe_code, reason = "test resets SIGPIPE to default action, simulating app host process")]
fn message_sent_after_thread_exits_does_not_trigger_sigpipe() {
    let (port, _) = server(|ws| {
        ws.close(None).unwrap();
        while ws.read().is_ok() {}
    });
    let (socket, events) = opened(port);
    assert!(matches!(next(&events), Input::Closed { .. }));
    ended(&events);
    // Dropping channel is followed by thread teardown: wait for full exit.
    std::thread::sleep(Duration::from_millis(100));
    let previous = unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    socket.send("sent after close".to_owned());
    socket.close();
    unsafe { libc::signal(libc::SIGPIPE, previous) };
}

#[test]
fn a_connection_reset_while_the_device_is_still_sending_yields_an_abnormal_close() {
    let (port, _) = server(|_| {
        // Closing with the device's bytes unread resets the connection.
        std::thread::sleep(Duration::from_millis(100));
    });
    let (socket, events) = opened(port);
    socket.send("x".repeat(1 << 23));
    assert!(matches!(next(&events), Input::Closed { socket: 7, code: 1006, reason } if !reason.is_empty()));
}

#[test]
fn binary_frames_are_ignored_and_text_frames_after_them_still_arrive() {
    let (port, _) = server(|ws| {
        ws.send(Message::binary(vec![1, 2, 3])).unwrap();
        ws.send(Message::text("after")).unwrap();
        while ws.read().is_ok() {}
    });
    let (_socket, events) = opened(port);
    assert!(matches!(next(&events), Input::Message { socket: 7, data } if data == "after"));
}

/// A flush failing other than would-block ends the connection at once: a reset met while flushing closes it without reading the frames
/// that arrived before the reset.
#[test]
fn a_reset_met_while_flushing_closes_without_reading_the_frames_before_it() {
    // The frames wake the device as they arrive, so now and then it reads them before the reset follows: try again then.
    let closed_first = (0..5).any(|_| {
        let (port, _) = server(reset_after_frames);
        let (socket, events) = opened(port);
        socket.send("x".repeat(1 << 24));
        match next(&events) {
            Input::Closed { socket: 7, code, .. } => {
                assert_eq!(code, 1006);
                true
            }
            _ => false,
        }
    });
    assert!(closed_first, "the device read frames that arrived before a reset every time");
}

/// Waits for the device to fill both socket buffers with a message this server never reads, then sends two frames and a reset.
#[expect(unsafe_code, reason = "setsockopt is a C FFI call; the linger value outlives the call")]
fn reset_after_frames(ws: &mut tungstenite::WebSocket<TcpStream>) {
    use std::os::fd::AsRawFd;
    std::thread::sleep(Duration::from_millis(300));
    // Linger 0 makes closing send a reset; set first, so the frames and the reset leave back to back.
    let linger = libc::linger { l_onoff: 1, l_linger: 0 };
    let size = libc::socklen_t::try_from(std::mem::size_of::<libc::linger>()).unwrap();
    let set = unsafe {
        libc::setsockopt(
            ws.get_ref().as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_LINGER,
            (&raw const linger).cast(),
            size,
        )
    };
    assert_eq!(set, 0);
    ws.write(Message::text("a")).unwrap();
    ws.write(Message::text("b")).unwrap();
    ws.flush().unwrap();
}
