//! Local mirror of a space seen by a connection: the private space is the device itself, while a shared space is the one occupied inside the device.
//! The connection only accesses cursors, checks if behind, reads pending mutations, receives pull responses and connection messages, and determines where/what to send for pulls through it.
//! What it should not know: the connection state machine; how space data is stored or landed.

use crate::device::Device;
use crate::device::PullRequest;
use crate::protocol::{Cookie, Heard, Pulled};
use crate::shared_space::QueryRequest;
use crate::sync::PROTOCOL_VERSION;
use crate::sync::error::Failure;
use crate::upload_queue::Mutation;
use crate::verifier::Asked;
use std::fmt::Write;

/// Which space: empty string indicates the private space.
#[derive(Clone, Copy)]
pub struct Mirror<'a>(pub &'a str);

/// Where and what an HTTP pull sends: private space uses POST with request in body; shared space uses GET with request in URL (for caching).
/// Two targets are equal when they send the same request.
pub struct Target {
    pub url: String,
    pub body: Option<String>,
    request: Box<Request>,
}

/// The request a target sends.
enum Request {
    Private(PullRequest),
    Shared(QueryRequest),
}

impl PartialEq for Target {
    fn eq(&self, other: &Self) -> bool {
        self.url == other.url && self.body == other.body
    }
}

impl Target {
    fn private(url: &str, request: PullRequest) -> Result<Self, Failure> {
        let body = serde_json::to_string(&request).map_err(|error| Failure::new(error.to_string()))?;
        Ok(Self {
            url: pull_url(url, &[]),
            body: Some(body),
            request: Box::new(Request::Private(request)),
        })
    }

    fn shared(url: &str, request: QueryRequest) -> Self {
        let mut params = Vec::new();
        if let Some(cookie) = request.cookie {
            params.push(("cookie", format_cookie(cookie)));
        }
        params.extend(request.cursor.clone().map(|cursor| ("cursor", cursor)));
        params.extend(request.landed.clone().map(|landed| ("landed", landed)));
        params.extend(request.at_least.map(|at_least| ("atLeast", at_least.to_string())));
        params.extend(request.incarnation.map(|incarnation| ("incarnation", incarnation.to_string())));
        Self {
            url: pull_url(url, &params),
            body: None,
            request: Box::new(Request::Shared(request)),
        }
    }

    /// The pull a device sends after an intermediate chunk answering this one, whose `next` is `cursor` (`url` is the sync endpoint of
    /// the space): the same request resuming at the cursor, without what only starts a pull (a refetch, ranges to rescan, a version
    /// floor, an incarnation), as the cloud's `continued` defines it. A streamed pull answers it without the device sending it.
    ///
    /// # Errors
    /// Returns an error if the request cannot be serialized.
    pub fn continued(&self, url: &str, cursor: &str) -> Result<Self, Failure> {
        let cursor = Some(cursor.to_owned());
        match &*self.request {
            Request::Private(request) => Self::private(
                url,
                PullRequest {
                    cursor,
                    refetch: false,
                    asked: Asked {
                        ranges: None,
                        ..request.asked.clone()
                    },
                    ..request.clone()
                },
            ),
            Request::Shared(request) => Ok(Self::shared(
                url,
                QueryRequest {
                    cursor,
                    at_least: None,
                    incarnation: None,
                    ..request.clone()
                },
            )),
        }
    }
}

impl Mirror<'_> {
    #[must_use]
    pub fn private(self) -> bool {
        self.0.is_empty()
    }

    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn cookie(self, device: &mut Device) -> Result<Option<Cookie>, Failure> {
        Ok(if self.private() {
            device.cookie()?
        } else {
            let (space, db, _) = device.shared(self.0)?;
            space.cookie(db)?
        })
    }

    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn behind(self, device: &mut Device, now: f64) -> Result<bool, Failure> {
        Ok(if self.private() {
            device.behind(now)?
        } else {
            let (space, db, _) = device.shared(self.0)?;
            space.behind(db)?
        })
    }

    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn staging(self, device: &mut Device) -> Result<bool, Failure> {
        Ok(if self.private() {
            device.staging()?
        } else {
            let (space, db, _) = device.shared(self.0)?;
            space.staging(db)?
        })
    }

    /// Subscription landed by pull differs from what was heard on this connection (only applies to shared spaces).
    #[must_use]
    pub fn stale(self, device: &mut Device) -> bool {
        !self.private() && device.shared(self.0).is_ok_and(|(space, _, _)| space.stale())
    }

    pub fn connecting(self, device: &mut Device) {
        // A shared space is always found: connections exist only for declared shared spaces, which stay until closing
        if self.private() {
            device.connecting();
        } else if let Ok((space, _, _)) = device.shared(self.0) {
            space.connecting();
        }
    }

    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn pending_count(self, device: &Device) -> Result<i64, Failure> {
        Ok(if self.private() { device.pending_count()? } else { 0 })
    }

    /// First ~limit bytes of pending mutations (not applicable to shared spaces).
    ///
    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn pending(self, device: &Device, limit: f64) -> Result<Vec<Mutation>, Failure> {
        Ok(if self.private() { device.pending(Some(limit))? } else { Vec::new() })
    }

    /// Where and what this pull sends (`url` is the sync endpoint of the space).
    ///
    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn target(self, device: &mut Device, url: &str, now: f64) -> Result<Target, Failure> {
        if self.private() {
            return Target::private(url, device.pull_request(now)?);
        }
        let (space, db, _) = device.shared(self.0)?;
        Ok(Target::shared(url, space.pull_request(db)?))
    }

    /// Receives pull response and returns whether it connected to the local state.
    ///
    /// # Errors
    /// Returns an error if the account changed or reading/writing the database fails.
    pub fn receive(self, device: &mut Device, pulled: &Pulled, now: f64) -> Result<bool, Failure> {
        Ok(if self.private() {
            device.receive(pulled, now)?
        } else {
            let (space, db, effects) = device.shared(self.0)?;
            space.receive(db, effects, pulled)?
        })
    }

    /// Receives a message from the connection and returns whether it connected; `pulling` indicates an in-flight pull.
    ///
    /// # Errors
    /// Returns an error if the account changed or reading/writing the database fails.
    pub fn heard(self, device: &mut Device, message: Heard, pulling: bool, now: f64) -> Result<bool, Failure> {
        Ok(if self.private() {
            device.heard(message, pulling, now)?
        } else {
            let (space, db, effects) = device.shared(self.0)?;
            space.heard(db, effects, &message, pulling)?
        })
    }

    /// Full resync; `discard_pending` only applies to the private space.
    ///
    /// # Errors
    /// Returns an error if reading or writing the database fails.
    pub fn resync(self, device: &mut Device, discard_pending: bool) -> Result<(), Failure> {
        if self.private() {
            device.resync(discard_pending)?;
        } else {
            let (space, db, effects) = device.shared(self.0)?;
            space.resync(db, effects)?;
        }
        Ok(())
    }
}

/// Cookie representation in URLs: version.nonce.
#[must_use]
pub fn format_cookie(cookie: Cookie) -> String {
    format!("{}.{}", cookie.version, cookie.nonce)
}

/// URL for pull or connection: sync address with protocol version and given parameters, matching what cloud accepts.
/// The sync address is pre-validated to have no query string or fragment; appends `/` if host-only without path (matching URL normalization).
#[must_use]
pub fn pull_url(url: &str, params: &[(&str, String)]) -> String {
    let host_only = url.split_once("://").is_some_and(|(_, rest)| !rest.contains('/'));
    let mut target = format!("{url}{}?v={PROTOCOL_VERSION}", if host_only { "/" } else { "" });
    for (name, value) in params {
        target.push('&');
        target.push_str(name);
        target.push('=');
        target.push_str(&form_encode(value));
    }
    target
}

/// Query string values encoded according to application/x-www-form-urlencoded (matches `URLSearchParams`: space is `+`, chars other than alphanumeric and `*-._` encoded as `%XX` UTF-8 bytes).
/// @see <https://url.spec.whatwg.org/#concept-urlencoded-serializer>
fn form_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => encoded.push(char::from(byte)),
            b' ' => encoded.push('+'),
            _ => {
                let _ = write!(encoded, "%{byte:02X}");
            }
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_urls_like_url_search_params() {
        assert_eq!(pull_url("https://sync.test/space", &[]), "https://sync.test/space?v=6");
        assert_eq!(pull_url("https://sync.test", &[]), "https://sync.test/?v=6");
        let params = [("cookie", "3.7".to_owned()), ("landed", "a b/{\"c\":1}".to_owned())];
        assert_eq!(
            pull_url("https://sync.test/s", &params),
            "https://sync.test/s?v=6&cookie=3.7&landed=a+b%2F%7B%22c%22%3A1%7D"
        );
    }

    /// The pull a device reads from a stream is the one the cloud goes on with: the cloud's test of `continued` takes the same request
    /// and gives the same request out.
    #[test]
    fn a_continued_pull_drops_only_what_starts_a_pull_as_the_cloud_does() {
        let cookie = Some(Cookie { version: 3, nonce: 1 });
        let private = Target::private(
            "https://sync.test/space",
            PullRequest {
                cookie,
                cursor: None,
                refetch: true,
                asked: Asked {
                    checksum: Some("c".to_owned()),
                    checksum_rows: Some(10),
                    ranges: Some(vec![crate::protocol::PullRange {
                        table: "note".to_owned(),
                        after: None,
                        until: None,
                    }]),
                },
                clients: vec!["c1".to_owned()],
                earliest: [("c1".to_owned(), 2)].into(),
            },
        )
        .unwrap();
        let continued = private.continued("https://sync.test/space", "at").unwrap();
        assert_eq!(
            continued.body.as_deref(),
            Some(
                r#"{"cookie":{"version":3,"nonce":1},"cursor":"at","checksum":"c","checksumRows":10,"clients":["c1"],"earliest":{"c1":2}}"#
            )
        );
        let shared = Target::shared(
            "https://sync.test/s",
            QueryRequest {
                cookie,
                landed: Some("sub".to_owned()),
                cursor: None,
                at_least: Some(4),
                incarnation: Some(2),
            },
        );
        let continued = shared.continued("https://sync.test/s", "at").unwrap();
        assert_eq!(continued.url, "https://sync.test/s?v=6&cookie=3.1&cursor=at&landed=sub");
    }
}
