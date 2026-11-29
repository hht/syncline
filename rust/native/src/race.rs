//! Which resolved address a connection uses: races the address families (Happy Eyeballs), for WebSocket connections and HTTP pulls alike.
//! What it should not know: how an address is connected to, or what is sent once connected.

use std::net::SocketAddr;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

/// Delay before starting the fallback address family, which every connection passes to [`race`]
pub const FALLBACK_DELAY: Duration = Duration::from_millis(300);
/// Minimum timeout per address when trying an address family serially
const SANE_MINIMUM: Duration = Duration::from_secs(2);

/// Races both address families (Happy Eyeballs): tries the first address's family serially, and if it has not connected after `fallback_delay` (or fails earlier), starts trying the other family serially in parallel, using whichever connects first and dropping (closing) any later connection from the other side. Without racing, on networks where one family silently drops packets, a leading address of that family waits out most of the timeout. If both families fail, returns the error from the primary family's first address (the fallback's when the primary reported none), or none when no address was tried. Follows Go's `net.Dialer` design.
/// @see <https://github.com/golang/go/blob/go1.25.0/src/net/dial.go> (`dialParallel`, `dialSerial`, `partialDeadline`)
/// @see <https://github.com/golang/go/blob/go1.25.0/src/net/ipsock.go> (`partition`)
/// @see <https://www.rfc-editor.org/rfc/rfc8305>
pub fn race<T, E, C>(addresses: Vec<SocketAddr>, deadline: Instant, fallback_delay: Duration, connect: C) -> Result<T, Option<E>>
where
    T: Send + 'static,
    E: Send + 'static,
    C: Fn(SocketAddr, Duration) -> Result<T, E> + Clone + Send + 'static,
{
    let first = addresses.first().is_some_and(SocketAddr::is_ipv6);
    let (primaries, fallbacks): (Vec<_>, Vec<_>) = addresses.into_iter().partition(|address| address.is_ipv6() == first);
    if fallbacks.is_empty() {
        return serial(&primaries, deadline, &connect);
    }
    let (sender, results) = mpsc::channel();
    let start = |sender: &mpsc::Sender<_>, addresses: Vec<SocketAddr>, primary: bool| {
        let (sender, connect) = (sender.clone(), connect.clone());
        // If the main thread has already returned, sending fails and any late connection is dropped and closed. Unlike Go, the losing side is not cancelled because std's blocking connect cannot be cancelled and runs at most until deadline.
        // A side whose thread panics, or that the system refuses a thread, drops its sender without reporting: it counts as failed.
        let _ = std::thread::Builder::new().spawn(move || drop(sender.send((primary, serial(&addresses, deadline, &connect)))));
    };
    start(&sender, primaries, true);
    // Until the fallback family starts, this function holds a sender, so the channel stays connected
    let mut waiting = Some((sender, fallbacks));
    let (mut primary_error, mut fallback_error) = (None, None);
    loop {
        let received = match waiting {
            Some(_) => results.recv_timeout(fallback_delay),
            None => results.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let late = matches!(received, Err(RecvTimeoutError::Timeout));
        match received {
            Ok((_, Ok(connected))) => return Ok(connected),
            Ok((true, Err(error))) => primary_error = error,
            Ok((false, Err(error))) => fallback_error = error,
            Err(RecvTimeoutError::Timeout) => {}
            // Both sides have ended without connecting
            Err(RecvTimeoutError::Disconnected) => return Err(primary_error.or(fallback_error)),
        }
        // Fallback delay elapsed or the primary family failed first
        if let Some((sender, fallbacks)) = waiting.take_if(|_| late || primary_error.is_some()) {
            start(&sender, fallbacks, false);
        }
    }
}

/// Tries addresses of one family serially: each gets an equal share of the remaining time, floored at `SANE_MINIMUM` (borrowed from subsequent addresses); returns the first address's error if all fail
fn serial<T, E>(
    addresses: &[SocketAddr],
    deadline: Instant,
    connect: &impl Fn(SocketAddr, Duration) -> Result<T, E>,
) -> Result<T, Option<E>> {
    let mut first = None;
    for (index, address) in addresses.iter().enumerate() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        // Only addresses after the first run out of time, except a fallback family started as the deadline passes, whose error `race` drops.
        if remaining.is_zero() {
            break;
        }
        let share = remaining / u32::try_from(addresses.len() - index).unwrap_or(u32::MAX);
        match connect(*address, share.max(SANE_MINIMUM.min(remaining))) {
            Ok(connected) => return Ok(connected),
            Err(error) => {
                first.get_or_insert(error);
            }
        }
    }
    Err(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Time a connection may take: the WebSocket connect timeout
    const TIMEOUT: Duration = Duration::from_secs(30);

    /// Fake connector: IPv6 addresses never answer (sleep for the full timeout then fail), IPv4 connects immediately; returns the connected address
    fn unanswered_ipv6(address: SocketAddr, timeout: Duration) -> std::io::Result<SocketAddr> {
        if address.is_ipv6() {
            std::thread::sleep(timeout);
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        Ok(address)
    }

    #[test]
    fn ipv6_unanswered_starts_ipv4_after_delay_and_uses_first_connected() {
        let (ipv6, ipv4): (SocketAddr, SocketAddr) = ("[2001:db8::1]:443".parse().unwrap(), "192.0.2.1:443".parse().unwrap());
        let started = Instant::now();
        let connected = race(vec![ipv6, ipv6, ipv4], started + TIMEOUT, FALLBACK_DELAY, unanswered_ipv6);
        assert_eq!(connected.unwrap(), ipv4);
        let elapsed = started.elapsed();
        // Without the race, IPv4 waits for both IPv6 addresses to use up the 30 s.
        assert!(elapsed >= FALLBACK_DELAY && elapsed < crate::HANG, "{elapsed:?}");
    }

    #[test]
    fn primary_family_failure_starts_fallback_immediately_and_returns_first_primary_error_when_both_fail() {
        let (ipv4, ipv6): (SocketAddr, SocketAddr) = ("192.0.2.1:443".parse().unwrap(), "[2001:db8::1]:443".parse().unwrap());
        let refused = |address: SocketAddr, _| -> Result<(), String> { Err(format!("refused {address}")) };
        let started = Instant::now();
        // A fallback delay as long as the timeout: waiting it out instead of starting at the failure takes 30 s.
        assert_eq!(
            race(vec![ipv4, ipv6], started + TIMEOUT, TIMEOUT, refused),
            Err(Some("refused 192.0.2.1:443".to_owned()))
        );
        assert!(started.elapsed() < crate::HANG, "{:?}", started.elapsed());
        assert_eq!(race(Vec::new(), started + TIMEOUT, FALLBACK_DELAY, refused), Err(None));
    }

    #[test]
    fn a_side_whose_thread_ends_without_reporting_counts_as_failed() {
        let (ipv6, ipv4): (SocketAddr, SocketAddr) = ("[2001:db8::1]:443".parse().unwrap(), "192.0.2.1:443".parse().unwrap());
        let refused = |address: SocketAddr, _| -> Result<(), String> {
            assert!(address.is_ipv4(), "an attempt on IPv6 panics its thread");
            Err(format!("refused {address}"))
        };
        assert_eq!(
            race(vec![ipv6, ipv4], Instant::now() + TIMEOUT, FALLBACK_DELAY, refused),
            Err(Some("refused 192.0.2.1:443".to_owned()))
        );
    }

    #[test]
    fn each_address_tried_serially_gets_an_equal_share_of_the_time_remaining() {
        let addresses: [SocketAddr; 3] = ["192.0.2.1:443", "192.0.2.2:443", "192.0.2.3:443"].map(|address| address.parse().unwrap());
        let shares = std::sync::Mutex::new(Vec::new());
        let refused = |_, share: Duration| -> Result<(), ()> {
            shares.lock().unwrap().push(share);
            Err(())
        };
        let started = Instant::now();
        assert_eq!(serial(&addresses, started + TIMEOUT, &refused), Err(Some(())));
        // 30 s over three addresses, then what remains over two, then all of it to the last; each read the time remaining after the
        // deadline was set and before serial returned, so each is short of its part of 30 s by at most the time serial took, however
        // machine load stretches it. A mistaken split puts some share at least 5 s off.
        let took = started.elapsed();
        let expected = [10_000, 15_000, 30_000].map(Duration::from_millis);
        let shares = shares.into_inner().unwrap();
        assert_eq!(shares.len(), 3);
        for (share, expected) in shares.iter().zip(expected) {
            assert!(
                *share <= expected && expected.saturating_sub(*share) <= took,
                "{shares:?} within {took:?}"
            );
        }
    }

    #[test]
    fn addresses_left_when_the_deadline_passes_are_not_tried_and_the_first_error_is_returned() {
        let (first, second): (SocketAddr, SocketAddr) = ("192.0.2.1:443".parse().unwrap(), "192.0.2.2:443".parse().unwrap());
        let tried = std::sync::Mutex::new(Vec::new());
        let unanswered = |address: SocketAddr, timeout: Duration| -> Result<(), String> {
            tried.lock().unwrap().push((address, timeout));
            std::thread::sleep(timeout);
            Err(format!("{address} timed out"))
        };
        let window = Duration::from_millis(100);
        assert_eq!(
            serial(&[first, second], Instant::now() + window, &unanswered),
            Err(Some("192.0.2.1:443 timed out".to_owned()))
        );
        // The first address gets no more than the time left, not SANE_MINIMUM.
        let tried = tried.into_inner().unwrap();
        assert!(
            matches!(tried[..], [(address, timeout)] if address == first && timeout <= window),
            "{tried:?}"
        );
    }
}
