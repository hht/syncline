import { randomUUID } from 'node:crypto';
import { writeRows } from '../../src/protocol/limits.ts';
import { withWorker } from './deploy.ts';
import { connect, next, sleep, tailCalls } from './device.ts';

/**
 * Probes the maximum mutation payload size executable on live Cloudflare: Durable Object invocations have a CPU limit (default 30 seconds) and isolate memory limits (128 MB),
 * whereas local workerd enforces neither; exceeding limits resets the object, causing device retries to fail identically. Deploys worker.ts under an ephemeral name using the current wrangler account,
 * testing each payload tier in a fresh space: performs an initial HTTP pull for a cookie, connects via WebSocket, and pushes a mutation of as many rows as the tier and `writeRows` allow; passing requires receiving a poke or hint (indicating execution),
 * while closed sockets or timeouts fail. wrangler tail reports per-invocation CPU and wall-clock times alongside failure outcomes (e.g., exceededCpu). Deletes the Worker after execution (deploy.ts).
 * Usage (repo root): node probes/cloudflare/push-size.ts [MiB ...], defaults to 1 2 4 6 8 9: a device writes at most 8 (`writeBytes`), and the cloud reads a push of at most 9 (`pushBytes`)
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */

const sizes = process.argv.slice(2).map(Number);

/**
 * Generates a mutation payload of about `bytes`, never more, with about the most rows it can hold up to `writeRows`, past which the cloud holds a
 * write unexecuted whatever its size. Keys take the bytes left, which the commit log stores again, and sort in another order than sent.
 */
function mutation(bytes: number) {
  const row = (key: string) => ({ op: 'put', table: 't', row: { i: key } });
  const text = (changes: object[]) => JSON.stringify([{ client: 'probe', id: 1, changes }]);
  // Without its key, a row takes these bytes and a comma.
  const empty = JSON.stringify(row('')).length + 1;
  const room = bytes - text([]).length;
  const digits = String(writeRows - 1).length;
  const rows = Math.min(writeRows, Math.floor(room / (empty + digits)));
  const width = Math.floor(room / rows) - empty;
  const key = (index: number) => [...String(index).padStart(width, '0')].reverse().join('');
  return { rows, text: text(Array.from({ length: rows }, (_, index) => row(key(index)))) };
}

/** Determines whether the subsequent message confirms execution: a poke confirming mutation 1 without holds, or a hint indicating the patch exceeded inline limits after commit. */
function executed(message: string) {
  const reply = JSON.parse(message) as { hint?: unknown; lmids?: Record<string, number>; held?: unknown[] };
  return reply.hint !== undefined || (reply.lmids?.probe === 1 && !reply.held?.length);
}

/** Tests a single size tier, returning elapsed time on success or close code, failure reason, or received message on failure. */
async function attempt(url: string, secret: string, mib: number) {
  const token = `${randomUUID()}.${secret}`;
  let socket: WebSocket;
  try {
    socket = await connect(url, token);
  } catch (error) {
    return `${mib} MiB: ${error instanceof Error ? error.message : String(error)}`;
  }
  try {
    const { rows, text } = mutation(mib * 1024 * 1024);
    const sentAt = performance.now();
    socket.send(text);
    const reply = await next(socket, 120_000);
    const result =
      'failure' in reply
        ? reply.failure
        : executed(reply.message)
          ? `executed, ${Math.round(performance.now() - sentAt)} ms`
          : `not executed: ${reply.message.slice(0, 300)}`;
    return `${mib} MiB (${Buffer.byteLength(text)} bytes, ${rows} rows): ${result}`;
  } finally {
    socket.close();
  }
}

await withWorker('wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  await tailCalls(name, onCleanUp);
  for (const mib of sizes.length > 0 ? sizes : [1, 2, 4, 6, 8, 9]) console.log(await attempt(url, secret, mib));
  // Tail log events arrive with slight delay.
  await sleep(30_000);
});
