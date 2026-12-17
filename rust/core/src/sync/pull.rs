//! How a device catches up via HTTP pull (shared across private and shared spaces, pre-connection and while connected):
//! Pulls one chunk at a time into the local database, reading the next from the open response when the cloud went on with the pull the device sends next, with only one pull in flight at any given moment (so responses chain onto cookies; notifications arriving while in-flight only record the target version).
//! Errors before connecting hand control back to connection (disconnects, reconnects with backoff); falling behind while connected does not close the connection, but in a shared space waits randomly first (preventing thundering herd when many devices receive hints simultaneously),
//! retrying on error with backoff, where each error fails any waiting manual sync. If the final chunk landed without advancing (target unreachable), waits with backoff instead of spinning.
//! When cloud returns its schema (schemaConflict): if judged compatible, retries once with cloud's fingerprint; fails if it still mismatches.
//! What it should not know: WebSocket connection management, push, and reconnection.
//! @see <https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/> (Jitter isn't only for retries)

use crate::protocol::Cookie;
use crate::sync::connection::Connection;
use crate::sync::connection::attempt::request_token;
use crate::sync::error::Failure;
use crate::sync::instructions::Instruction;
use crate::sync::mirror::{Mirror, Target};
use crate::sync::{Context, SCHEMA_CONFLICT, SCHEMA_HEADER, VERSION_CONFLICT};
use std::collections::HashMap;

/// What to do after pull finishes.
pub(super) enum After {
    /// Pull before connecting: connect WebSocket after pull (with this token).
    Attach(String),
    /// Pull triggered by falling behind while connected.
    PullUp,
}

/// Whether the received chunk is final or intermediate, or stale and discarded (a notification chaining on the cookie landed while pull was in flight, `StaleOf` in model).
#[derive(PartialEq, Eq)]
enum Landed {
    Final,
    Staged,
    Stale,
}

/// Which step is in progress.
enum Step {
    /// Between steps.
    Idle,
    Waiting {
        timer: u32,
    },
    Token {
        request: u32,
        timeout: u32,
    },
    Fetching {
        request: u32,
        /// Local cookie when request was sent.
        sent: Option<Cookie>,
        /// Token to send this pull with again once the cloud schema is judged compatible; none once it was judged, or for an answer
        /// read from a response that already gave one.
        resend: Option<String>,
        target: Target,
        /// Read from a response that already gave an answer, rather than sent.
        read: bool,
    },
    Applying,
}

/// An ongoing pull catching up to current state: exists only while its attempt is live, as cancelling an attempt drops its pull.
pub(super) struct Pull {
    attempt: u64,
    /// Pull at least once (cloud requires pull before connect).
    first: bool,
    /// Number of consecutive failures while connected.
    retries: i32,
    /// A chunk landed (staged or final): a failure before connecting then retries at the first backoff delay.
    landed: bool,
    /// Token recently obtained for connection; fetched per request if none (a chunk read from the open response needs none).
    token: Option<String>,
    /// Local cookie prior to this chunk.
    before: Option<Cookie>,
    then: After,
    step: Step,
    stream: Option<Stream>,
}

impl Pull {
    /// Pulling while connected (behind after a hint or verification) rather than before connecting.
    fn connected(&self) -> bool {
        matches!(self.then, After::PullUp)
    }
}

mod advance;
mod stream;

use stream::Stream;

impl Connection {
    /// Pull in flight: notifications arriving now are not applied immediately, only recording target version.
    pub(super) fn pulling(&self) -> bool {
        self.pull.is_some()
    }

    /// Pull until caught up: errors before connecting return to connection; errors while connected retry with backoff. Caller must ensure no pull is in flight.
    pub(super) fn start_pull(&mut self, ctx: &mut Context, attempt: u64, once: bool, token: Option<String>, then: After) {
        self.update_with_local(ctx, |status| status.downloading = true);
        let pull = Pull {
            attempt,
            first: once,
            retries: 0,
            landed: false,
            token,
            before: None,
            then,
            step: Step::Idle,
            stream: None,
        };
        let connected = pull.connected();
        self.pull = Some(pull);
        // A hint reaches every connected device of a shared space, so their pulls spread over the cloud's window (at least a second); a private
        // space has the few devices of one user and gets no window, so waiting would only delay confirming its own pushes
        if connected && !self.mirror().private() {
            let delay = self.backoff.of(0, ctx.random);
            self.pull_wait(ctx, delay);
        } else {
            self.iterate(ctx);
        }
    }

    /// Current connection invalidated: cancels in-flight pull, timers, and requests, ignoring returning results.
    pub(super) fn cancel_pull(&mut self, out: &mut crate::sync::instructions::Out) {
        let Some(mut pull) = self.pull.take() else { return };
        pull.close(out);
        match pull.step {
            Step::Waiting { timer } => out.cancel(Some(timer)),
            Step::Token { timeout, .. } => out.cancel(Some(timeout)),
            Step::Fetching { request, .. } => out.push(Instruction::Abort { request }),
            Step::Idle | Step::Applying => {}
        }
    }

    /// Pulls next chunk, or completes. A pull must be in place.
    fn iterate(&mut self, ctx: &mut Context) {
        let mirror = Mirror(&self.channel);
        let Some(pull) = &mut self.pull else { return };
        let more = pull.first
            || match mirror.behind(ctx.device, ctx.now) {
                Ok(behind) => behind,
                Err(error) => return self.thrown(ctx, error),
            };
        if !more {
            return self.finish(ctx, Ok(()));
        }
        pull.before = match mirror.cookie(ctx.device) {
            Ok(before) => before,
            Err(error) => return self.thrown(ctx, error),
        };
        // The pull to send next is already answered by the open response when it is the one the cloud went on with
        if let Some(stream) = pull.stream.take() {
            let target = match mirror.target(ctx.device, &self.url, ctx.now) {
                Ok(target) => target,
                Err(error) => {
                    ctx.out.push(Instruction::Abort { request: stream.request });
                    return self.thrown(ctx, error);
                }
            };
            if target == stream.continued {
                ctx.out.push(Instruction::Read { request: stream.request });
                pull.step = Step::Fetching {
                    request: stream.request,
                    sent: pull.before,
                    resend: None,
                    target,
                    read: true,
                };
                return;
            }
            ctx.out.push(Instruction::Abort { request: stream.request });
        }
        if let Some(token) = pull.token.clone() {
            self.fetch(ctx, token);
        } else {
            let (request, timeout) = request_token(ctx.out, &self.channel);
            pull.step = Step::Token { request, timeout };
        }
    }

    /// Integrator returned requested token for pull (unrecognized requests are ignored).
    pub(super) fn pull_token(&mut self, ctx: &mut Context, request: u32, token: Result<String, Failure>) {
        let Some(Pull {
            step: Step::Token { request: asked, timeout },
            ..
        }) = &self.pull
        else {
            return;
        };
        if *asked != request {
            return;
        }
        ctx.out.cancel(Some(*timeout));
        match token {
            Ok(token) => self.fetch(ctx, token),
            Err(error) => self.stepped(ctx, Err(error)),
        }
    }

    /// Sends a pull request, whose response may go on with the chunks of the pulls after it: private space includes schema fingerprint.
    fn fetch(&mut self, ctx: &mut Context, token: String) {
        let sent = match self.mirror().cookie(ctx.device) {
            Ok(sent) => sent,
            Err(error) => return self.thrown(ctx, error),
        };
        let target = match self.mirror().target(ctx.device, &self.url, ctx.now) {
            Ok(target) => target,
            Err(error) => return self.thrown(ctx, error),
        };
        self.send(ctx, sent, token, target, false);
    }

    /// Sends the pull to `target` with `token` (`judged` once the cloud schema was judged and its fingerprint adopted).
    fn send(&mut self, ctx: &mut Context, sent: Option<Cookie>, token: String, target: Target, judged: bool) {
        let request = ctx.out.id();
        let mut headers = HashMap::from([("Authorization", format!("Bearer {token}"))]);
        if let Some(handshake) = &self.handshake {
            headers.insert(SCHEMA_HEADER, handshake.fingerprint().to_owned());
        }
        if target.body.is_some() {
            headers.insert("Content-Type", "application/json".to_owned());
        }
        ctx.out.push(Instruction::Fetch {
            request,
            url: target.url.clone(),
            method: target.body.is_some().then_some("POST"),
            headers,
            body: target.body.clone(),
        });
        // Sent only for the pull in place
        if let Some(pull) = &mut self.pull {
            pull.step = Step::Fetching {
                request,
                sent,
                resend: (!judged).then_some(token),
                target,
                read: false,
            };
        }
    }

    /// Response received (unrecognized requests ignored): unsuccessful status is an error (protocol version and schema conflicts have distinct errors); on success, parses and enqueues to receive.
    pub fn response(&mut self, ctx: &mut Context, request: u32, status: u16, body: &str) {
        let Some(pull) = &mut self.pull else { return };
        let (sent, resend, target) = match std::mem::replace(&mut pull.step, Step::Idle) {
            Step::Fetching {
                request: asked,
                sent,
                resend,
                target,
                ..
            } if asked == request => (sent, resend, target),
            step => {
                pull.step = step;
                return;
            }
        };
        if status == VERSION_CONFLICT {
            return self.stepped(ctx, Err(Failure::version(body.trim().parse().unwrap_or(0))));
        }
        // The cloud answers 412 only to a schema fingerprint, which only private spaces send; any other 412 is a failed status
        if status == SCHEMA_CONFLICT
            && let Some(handshake) = &mut self.handshake
        {
            return match handshake.judge(body) {
                Err(error) => self.stepped(ctx, Err(Failure::new(error))),
                Ok(Some(found)) => self.stepped(ctx, Err(Failure::schema(found))),
                Ok(None) => match resend {
                    Some(token) => self.send(ctx, sent, token, target, true),
                    None => self.stepped(
                        ctx,
                        Err(Failure::new(
                            "cloud schema was judged compatible, but schema fingerprint still mismatched",
                        )),
                    ),
                },
            };
        }
        // Only a 200 holds answers, the one status a host keeps a response open for
        if status != 200 {
            return self.stepped(ctx, Err(Failure::new(format!("pull failed (HTTP {status})"))));
        }
        self.answered(ctx, request, sent, &target, body);
    }

    /// Request failed (network error, timeout waiting for data).
    pub fn request_failed(&mut self, ctx: &mut Context, request: u32, error: &str) {
        if let Some(Pull {
            step: Step::Fetching { request: asked, .. },
            ..
        }) = &self.pull
            && *asked == request
        {
            self.stepped(ctx, Err(Failure::new(error)));
        }
    }
}
