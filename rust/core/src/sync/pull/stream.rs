//! Which response stays open after an answer: only an intermediate chunk leaves it open, for the pull that follows to read its next
//! answer, and it is closed whenever the pull goes anywhere else.
//! What it should not know: how pulls are assembled or sent, or how answers land.

use super::{Pull, Step};
use crate::protocol::{Cookie, Pulled};
use crate::sync::connection::Connection;
use crate::sync::error::Failure;
use crate::sync::instructions::Instruction;
use crate::sync::mirror::Target;
use crate::sync::{Context, Job, wire};

/// A response kept open after an intermediate chunk: the cloud goes on answering `continued`, the pull this device sends next unless
/// something changed since (Continued in model/Private.tla).
pub(super) struct Stream {
    pub(super) request: u32,
    pub(super) continued: Target,
    pub(super) token: String,
}

impl Stream {
    /// The response `request` (sent to `target` with `token`) kept open after `pulled`: only an intermediate chunk leaves it open, for the
    /// cloud to go on with the pull this device sends next (`url` is the sync endpoint of the space).
    pub(super) fn after(pulled: &Pulled, request: u32, target: &Target, url: &str, token: String) -> Result<Option<Self>, Failure> {
        let Pulled::Chunk(chunk) = pulled else { return Ok(None) };
        let continued = target.continued(url, &chunk.next)?;
        Ok(Some(Self { request, continued, token }))
    }
}

impl Pull {
    /// Closes the response kept open, if any.
    pub(super) fn close(&mut self, out: &mut crate::sync::instructions::Out) {
        if let Some(stream) = self.stream.take() {
            out.push(Instruction::Abort { request: stream.request });
        }
    }
}

impl Connection {
    /// A successful status's answer, enqueued to receive; the response stays open after an intermediate chunk, and is closed otherwise.
    pub(super) fn answered(&mut self, ctx: &mut Context, request: u32, sent: Option<Cookie>, token: String, target: &Target, body: &str) {
        let pulled = match wire::pulled(body) {
            Ok(pulled) => pulled,
            Err(error) => {
                ctx.out.push(Instruction::Abort { request });
                return self.thrown(ctx, Failure::new(error));
            }
        };
        let stream = Stream::after(&pulled, request, target, &self.url, token);
        if !matches!(stream, Ok(Some(_))) {
            ctx.out.push(Instruction::Abort { request });
        }
        let stream = match stream {
            Ok(stream) => stream,
            Err(error) => return self.thrown(ctx, error),
        };
        let Some(pull) = &mut self.pull else { return };
        pull.stream = stream;
        pull.step = Step::Applying;
        ctx.jobs.push(Job::Receive {
            channel: self.channel.clone(),
            attempt: pull.attempt,
            pulled,
            sent,
        });
    }

    /// An open response ended between answers (unrecognized requests ignored): the cloud ended its stream, and the device sends the pull it
    /// asked for itself; a response ending before its first answer is a failure.
    pub fn ended(&mut self, ctx: &mut Context, request: u32) {
        let Some(Pull {
            step: Step::Fetching { request: asked, read, .. },
            ..
        }) = &self.pull
        else {
            return;
        };
        if *asked != request {
            return;
        }
        if !*read {
            return self.stepped(ctx, Err(Failure::new("pull response held no answer")));
        }
        if let Some(pull) = &mut self.pull {
            pull.step = Step::Idle;
        }
        self.iterate(ctx);
    }
}
