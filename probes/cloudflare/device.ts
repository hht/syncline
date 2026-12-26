import { spawn } from 'node:child_process';
import { framesType, unframe } from '../../src/protocol/frames.ts';
import { bearer, type Chunk, type Cookie, type Op, type Poke, subprotocol } from '../../src/protocol/messages.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { wranglerBin } from './deploy.ts';

/**
 * Simulates a client device for probes: performs full HTTP pulls, connects via WebSocket,
 * and waits for incoming messages, using wrangler tail to report invocation CPU times logged by the platform.
 * Out of scope: what is probed or how the Worker is deployed.
 */

/** Requests a pull answer, as a body of frames: a freshly deployed Worker answers otherwise until its route is live. */
async function answer(
  url: string,
  token: string,
  asked: { cookie: Cookie | null; clients?: string[] | undefined; cursor: string | undefined },
) {
  for (let tries = 1; ; tries += 1) {
    const response = await fetch(pullURL(url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(asked),
    });
    if (response.headers.get('Content-Type') === framesType && response.body !== null) return response.body;
    const text = await response.text();
    if (tries === 30) throw new Error(`Expected a pull answer: ${response.status} ${text.slice(0, 200)}`);
    console.error(`Pull answered ${response.status}, asking again in 2 seconds: a time measured over it is too long`);
    await sleep(2000);
  }
}

/**
 * Performs an HTTP pull from `cookie`, a full one by default, chaining chunks to the final poke with combined patches, using POST with
 * request body for private spaces; the poke confirms the writes of `clients`.
 */
export async function pull(url: string, token: string, cookie: Cookie | null = null, clients?: string[]): Promise<Poke> {
  const patch: Op[] = [];
  let cursor: string | undefined;
  for (;;) {
    const before = cursor;
    for await (const text of unframe(await answer(url, token, { cookie, clients, cursor }))) {
      const result = JSON.parse(text) as Poke | Chunk;
      patch.push(...result.patch);
      if ('cookie' in result) return { ...result, patch };
      cursor = result.next;
    }
    if (cursor === before) throw new Error('Pull answer ended without moving on');
  }
}

/** Awaits the next WebSocket event (message, close, or timeout), resolving with whichever arrives first. */
export function next(socket: WebSocket, ms: number) {
  return new Promise<{ message: string } | { failure: string }>((resolve) => {
    const timer = setTimeout(() => done({ failure: `no response after ${ms / 1000} seconds` }), ms);
    const done = (result: { message: string } | { failure: string }) => {
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      resolve(result);
    };
    const onMessage = ({ data }: MessageEvent) => done({ message: String(data) });
    const onClose = ({ code, reason }: CloseEvent) => done({ failure: `connection closed ${code} ${reason}` });
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
  });
}

/** Performs a full pull to obtain a cookie, establishes a WebSocket connection, and awaits catch-up, throwing if catch-up fails. */
export async function connect(url: string, token: string) {
  const pulled = await pull(url, token);
  const socket = new WebSocket(pullURL(url.replace(/^http/, 'ws'), { cookie: pulled.cookie }), [subprotocol, `${bearer}${token}`]);
  const caughtUp = await next(socket, 30_000);
  if ('failure' in caughtUp) {
    socket.close();
    throw new Error(`No catch-up received after connect: ${caughtUp.failure}`);
  }
  return socket;
}

/** Pushes mutation `id` of client probe (changes) and waits for confirmation, returning elapsed time or failure reason. */
export async function push(url: string, token: string, changes: unknown[], id = 1) {
  const socket = await connect(url, token);
  try {
    const text = JSON.stringify([{ client: 'probe', id, changes }]);
    const sentAt = performance.now();
    socket.send(text);
    const reply = await next(socket, 180_000);
    if ('failure' in reply) return reply.failure;
    const confirmed = JSON.parse(reply.message) as { hint?: unknown; lmids?: Record<string, number>; held?: unknown[] };
    const executed = confirmed.hint !== undefined || (confirmed.lmids?.probe === id && !confirmed.held?.length);
    return executed
      ? `executed, ${Math.round(performance.now() - sentAt)} ms (${Buffer.byteLength(text)} bytes)`
      : `not executed: ${reply.message.slice(0, 300)}`;
  } finally {
    socket.close();
  }
}

/**
 * Tails live Worker logs, reporting invocations with CPU time over 100 ms or non-ok outcomes such as exceededCpu, registering process cleanup with onCleanUp.
 * Waits 5 seconds before returning to avoid missing subsequent invocations while tail connects; events arrive with a delay, so callers wait briefly after probing finishes.
 */
export async function tailCalls(name: string, onCleanUp: (stop: () => void) => void) {
  const tail = spawn(wranglerBin, ['tail', name, '--format', 'json'], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] });
  onCleanUp(() => tail.kill());
  let logged = '';
  tail.stdout?.on('data', (chunk: Buffer) => {
    logged += chunk.toString();
    const event = /"wallTime":\s*(\d+),\s*"cpuTime":\s*(\d+),[\s\S]*?"outcome":\s*"(\w+)"/g;
    let last = 0;
    for (const match of logged.matchAll(event)) {
      const [text, wall, cpu, outcome] = match;
      if (Number(cpu) > 100 || outcome !== 'ok') console.log(`platform logged: ${outcome}, CPU ${cpu} ms, wall ${wall} ms`);
      last = match.index + text.length;
    }
    logged = logged.slice(last);
  });
  await sleep(5000);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
