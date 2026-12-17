//! Where to proceed after a received chunk is accepted by the device: pull the next chunk; once the final chunk lands, connect WebSocket or return to connected state as planned; if stalled or errored, wait with backoff before pulling again;
//! errors before connecting hand control back to connection; unaccepted chunks (mismatched cookies) are treated as failures.
//! What it should not know: how requests are assembled or sent.

use super::{After, Landed, Pull, Step};
use crate::protocol::{Cookie, Pulled};
use crate::sync::Context;
use crate::sync::connection::{Connection, Kind};
use crate::sync::error::Failure;
use crate::sync::instructions::Timer;

impl Connection {
    /// Turn to receive pull result (from queue): if it does not connect to the local cookie, it is discarded if the local cookie has changed since the request was sent; only treated as an error if the cookie remained unchanged.
    pub fn received(&mut self, ctx: &mut Context, attempt: u64, pulled: &Pulled, sent: Option<Cookie>) {
        let Some(Pull {
            step: Step::Applying,
            attempt: pulling,
            ..
        }) = &self.pull
        else {
            return;
        };
        if *pulling != attempt {
            return;
        }
        let landed = (|| -> Result<Result<Landed, Failure>, Failure> {
            if !self.mirror().receive(ctx.device, pulled, ctx.now)? {
                let now = self.mirror().cookie(ctx.device)?;
                return Ok(if sent == now {
                    Err(Failure::new("pull response does not match local cookie"))
                } else {
                    Ok(Landed::Stale)
                });
            }
            let progress = match pulled {
                Pulled::Chunk(chunk) => chunk.progress,
                _ => None,
            };
            self.update_with_local(ctx, |status| {
                status.download_error = None;
                status.download_progress = progress;
            });
            let Pulled::Poke(poke) = pulled else {
                return Ok(Ok(Landed::Staged));
            };
            // Pushes confirmed accordingly, whether confirmation arrives via WebSocket or HTTP.
            self.confirm(ctx, &poke.lmids);
            // If the final chunk of a shared space is older than staged chunks (stale cache copy), device stages it as intermediate: not considered landed.
            Ok(Ok(if self.mirror().staging(ctx.device)? {
                Landed::Staged
            } else {
                Landed::Final
            }))
        })();
        match landed {
            Ok(result) => self.stepped(ctx, result),
            Err(error) => self.thrown(ctx, error),
        }
    }

    /// Chunk pull completed (or errored): continues pulling if progressed; otherwise hands back to connection if before connecting, or waits
    /// with backoff if connected, unless the error stops sync (another account) or needs an app update, which fails the attempt.
    pub(super) fn stepped(&mut self, ctx: &mut Context, result: Result<Landed, Failure>) {
        let Some(pull) = &mut self.pull else { return };
        // Only a staged chunk goes on to the pull an open response may answer
        if !matches!(result, Ok(Landed::Staged)) {
            pull.close(ctx.out);
        }
        pull.landed |= matches!(result, Ok(Landed::Staged | Landed::Final));
        let (connected, before) = (pull.connected(), pull.before);
        // Another account, or a cloud the app is too old for, ends the attempt as it does before connecting: retrying cannot help
        if connected
            && let Err(error) = &result
            && (error.is_account() || error.needs_update())
        {
            let (attempt, error) = (pull.attempt, error.clone());
            self.cancel(ctx.out);
            return self.fail(ctx, attempt, error, Kind::Download);
        }
        if connected && let Err(error) = &result {
            self.update_with_local(ctx, |status| status.download_error = Some(error.clone()));
            self.status.fail(ctx.out, error);
        }
        let stalled = match &result {
            Err(_) => true,
            Ok(Landed::Final) => {
                let stuck = (|| -> Result<bool, Failure> {
                    let now = self.mirror().cookie(ctx.device)?;
                    Ok(self.mirror().behind(ctx.device, ctx.now)? && before.map(|c| c.version) == now.map(|c| c.version))
                })();
                match stuck {
                    Ok(stuck) => stuck,
                    Err(error) => return self.thrown(ctx, error),
                }
            }
            Ok(_) => false,
        };
        // Status updates leave the pull in place
        let Some(pull) = &mut self.pull else { return };
        pull.first = false;
        if !stalled {
            pull.retries = 0;
            return self.iterate(ctx);
        }
        if !connected {
            return self.finish(ctx, result.map(|_| ()));
        }
        let retries = pull.retries;
        pull.retries += 1;
        let delay = self.backoff.of(retries, ctx.random);
        self.pull_wait(ctx, delay);
    }

    pub(super) fn pull_wait(&mut self, ctx: &mut Context, delay: f64) {
        let timer = ctx.out.schedule(
            Timer::PullWait {
                channel: self.channel.clone(),
            },
            delay,
        );
        // Callers wait only with a pull in place
        if let Some(pull) = &mut self.pull {
            pull.step = Step::Waiting { timer };
        }
    }

    pub(in crate::sync) fn pull_waited(&mut self, ctx: &mut Context) {
        // Only this timer moves a pull out of waiting, and cancelling the pull cancels it
        if matches!(
            self.pull,
            Some(Pull {
                step: Step::Waiting { .. },
                ..
            })
        ) {
            self.iterate(ctx);
        }
    }

    /// Unusable responses and database errors: handed back to connection if before connecting (fails and reports); if connected,
    /// reported and retried with backoff, so the pull (and `sync()` waiting on it) does not stop.
    pub(super) fn thrown(&mut self, ctx: &mut Context, error: Failure) {
        if self.pull.as_ref().is_some_and(Pull::connected) {
            ctx.out.report(error.clone());
            return self.stepped(ctx, Err(error));
        }
        // Gone only after two faults: confirming a landed chunk broke the link (dropping the pull), then a read failed
        let Some(mut pull) = self.pull.take() else { return };
        pull.close(ctx.out);
        self.fail_pull(ctx, pull.attempt, error.clone(), pull.landed);
        ctx.out.report(error);
    }

    /// Pull finished (pull before connecting may carry an error): no longer downloading; proceeds with post-pull actions.
    pub(super) fn finish(&mut self, ctx: &mut Context, result: Result<(), Failure>) {
        // Callers finish only the pull in place
        let Some(mut pull) = self.pull.take() else { return };
        pull.close(ctx.out);
        let attempt = pull.attempt;
        if result.is_ok() {
            self.update_with_local(ctx, crate::sync::status::done_downloading);
        }
        match (pull.then, result) {
            (After::Attach(_), Err(error)) => self.fail_pull(ctx, attempt, error, pull.landed),
            (After::Attach(token), Ok(())) => {
                self.pull_needed = false;
                self.attach(ctx, attempt, &token);
            }
            (After::PullUp, _) => self.pulled_up(ctx, attempt),
        }
    }
}
