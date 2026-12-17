//! Which token each request of a pull carries, and the WebSocket after a pull before connecting: the attempt's token goes with the first
//! request, or with the WebSocket when no request carried it; every other one is asked of the integrator afresh, so a long download does
//! not outlive its token. A token asked for the WebSocket keeps the pull in place, so cancelling the attempt drops the request, and it
//! times out as any token request.
//! What it should not know: how requests are assembled or sent, or how answers land.

use super::{Pull, Step};
use crate::sync::Context;
use crate::sync::connection::Connection;
use crate::sync::connection::attempt::request_token;
use crate::sync::error::Failure;

impl Connection {
    /// Sends the pull's next request with the attempt's token if no request carried it yet, or asks a fresh one. A pull must be in place.
    pub(super) fn request(&mut self, ctx: &mut Context) {
        let Some(pull) = &mut self.pull else { return };
        if let Some(token) = pull.token.take() {
            return self.fetch(ctx, token);
        }
        let (request, timeout) = request_token(ctx.out, &self.channel);
        pull.step = Step::Token { request, timeout };
    }

    /// Connects the WebSocket once `pull`, before connecting, reached head: with the attempt's token if no request carried it, or else
    /// with a fresh one, asked with the pull put back in place.
    pub(super) fn connect_after(&mut self, ctx: &mut Context, mut pull: Pull) {
        if let Some(token) = pull.token.take() {
            return self.attach(ctx, pull.attempt, &token);
        }
        let (request, timeout) = request_token(ctx.out, &self.channel);
        pull.step = Step::Attaching { request, timeout };
        self.pull = Some(pull);
    }

    /// Integrator returned requested token for pull, or for connecting once pulled to head (unrecognized requests are ignored).
    pub(in crate::sync) fn pull_token(&mut self, ctx: &mut Context, request: u32, token: Result<String, Failure>) {
        let Some(pull) = &self.pull else { return };
        let (Step::Token { request: asked, timeout } | Step::Attaching { request: asked, timeout }) = pull.step else {
            return;
        };
        if asked != request {
            return;
        }
        ctx.out.cancel(Some(timeout));
        if matches!(pull.step, Step::Attaching { .. })
            && let Some(pull) = self.pull.take()
        {
            return match token {
                Ok(token) => self.attach(ctx, pull.attempt, &token),
                Err(error) => self.fail_pull(ctx, pull.attempt, error, pull.landed),
            };
        }
        match token {
            Ok(token) => self.fetch(ctx, token),
            Err(error) => self.stepped(ctx, Err(error)),
        }
    }
}
