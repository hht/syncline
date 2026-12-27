import { spawn } from 'node:child_process';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { createGunzip } from 'node:zlib';
import { untilJson, withWorker, wranglerBin } from './deploy.ts';

/**
 * Probes, on live Cloudflare, what a streamed pull costs against one request per chunk: chunks of about 1,000,000 characters read
 * from a Durable Object one request each (pulls before they streamed, from the object and from Workers Cache), as one stream from the object (a
 * private space), and as one stream the entry Worker chains from cached chunks (a shared space). Also whether a stream the reader stops
 * reading stops the object producing, whether other requests run meanwhile, whether a cancelled stream stops it, and what the platform
 * bills each kind of request in CPU. Deploys stream-worker.ts (via deploy.ts) and deletes it when finished; writes about 200,000 rows.
 * Usage (repo root): node probes/cloudflare/stream.ts
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 * @see https://developers.cloudflare.com/workers/platform/limits/#subrequests
 * @see https://streams.spec.whatwg.org/#rs-constructor
 */

const rows = 200_000;
const seedBatch = 5_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Streamed = { ttfb: number; seconds: number; wire: number; chars: number; lines: number; encoding: string; gaps: number[] };

/** Newline-separated lines as text arrives: how many, their characters, and the milliseconds between consecutive ones. */
class Lines {
  #pending = '';
  #last = performance.now();
  chars = 0;
  count = 0;
  readonly gaps: number[] = [];

  /** Takes a piece of text, returning how many lines it completed. */
  push(text: string) {
    this.#pending += text;
    let completed = 0;
    for (let end = this.#pending.indexOf('\n'); end >= 0; end = this.#pending.indexOf('\n')) {
      this.chars += end;
      this.count += 1;
      completed += 1;
      this.#pending = this.#pending.slice(end + 1);
      const now = performance.now();
      this.gaps.push(Math.round(now - this.#last));
      this.#last = now;
    }
    return completed;
  }
}

type Reading = { pause?: number; during?: () => Promise<void>; stopAfter?: number };

/**
 * GETs `url` asking for gzip and reads the body as newline-separated lines: time to first byte, total time, bytes on the wire, and the
 * time between consecutive lines. `pause` stops reading after the first line for that long, running `during` meanwhile; `stopAfter`
 * disconnects after that many lines.
 */
function streamed(url: string, reading: Reading = {}) {
  return new Promise<Streamed>((resolve, reject) => {
    const sent = performance.now();
    const req = request(url, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`${url}: ${res.statusCode}`));
      read(res, sent, reading, () => req.destroy()).then(resolve, reject);
    });
    req.on('error', (error) => (reading.stopAfter === undefined ? reject(error) : undefined));
    req.end();
  });
}

/** Reads a response's lines as {@link streamed} describes; `disconnect` cuts the connection. */
function read(res: IncomingMessage, sent: number, { pause = 0, during, stopAfter }: Reading, disconnect: () => void) {
  return new Promise<Streamed>((resolve, reject) => {
    const ttfb = performance.now() - sent;
    const encoding = String(res.headers['content-encoding'] ?? 'identity');
    let wire = 0;
    res.on('data', (part: Buffer) => {
      wire += part.length;
    });
    const gunzip = encoding === 'gzip' ? createGunzip() : undefined;
    gunzip?.on('error', reject);
    const text = gunzip ? res.pipe(gunzip) : res;
    const lines = new Lines();
    const result = () => ({
      ttfb,
      seconds: (performance.now() - sent) / 1000,
      wire,
      chars: lines.chars,
      lines: lines.count,
      encoding,
      gaps: lines.gaps,
    });
    // A pipe resumes a source it reads, so a gzip body is unpiped to stop reading the socket
    const paused = () => {
      if (gunzip) res.unpipe(gunzip);
      res.pause();
      void Promise.all([sleep(pause), during?.()]).then(() => (gunzip ? res.pipe(gunzip) : res.resume()), reject);
    };
    text.on('data', (part: Buffer) => {
      const first = lines.count === 0;
      if (lines.push(part.toString()) === 0) return;
      if (stopAfter !== undefined && lines.count >= stopAfter) {
        disconnect();
        resolve(result());
      } else if (first && pause > 0) paused();
    });
    text.on('end', () => resolve(result()));
    text.on('error', reject);
  });
}

/** GETs one chunk: time, bytes on the wire, and the key the next chunk starts after (undefined at the end). */
function chunk(url: string) {
  return new Promise<{ seconds: number; wire: number; next: string | undefined; cache: string }>((resolve, reject) => {
    const sent = performance.now();
    request(url, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      let wire = 0;
      res.on('data', (part: Buffer) => {
        wire += part.length;
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`${url}: ${res.statusCode}`));
        const next = res.headers['probe-next'];
        resolve({
          seconds: (performance.now() - sent) / 1000,
          wire,
          next: typeof next === 'string' ? next : undefined,
          cache: String(res.headers['cf-cache-status'] ?? ''),
        });
      });
      res.on('error', reject);
    })
      .on('error', reject)
      .end();
  });
}

/** Reads every chunk one request at a time, as devices pulled before pulls streamed. */
async function oneByOne(base: string) {
  const started = performance.now();
  let wire = 0;
  let count = 0;
  const caches = new Map<string, number>();
  for (let after: string | undefined = ''; after !== undefined; count += 1) {
    const answer = await chunk(`${base}&${new URLSearchParams({ after })}`);
    wire += answer.wire;
    caches.set(answer.cache, (caches.get(answer.cache) ?? 0) + 1);
    after = answer.next;
  }
  return { seconds: (performance.now() - started) / 1000, chunks: count, wireMB: wire / 2 ** 20, cache: Object.fromEntries(caches) };
}

const rate = ({ wire, seconds }: Streamed) => wire / 2 ** 20 / seconds;
const summary = (result: Streamed) => ({
  ttfb: Math.round(result.ttfb),
  seconds: Number(result.seconds.toFixed(1)),
  lines: result.lines,
  jsonMB: Number((result.chars / 2 ** 20).toFixed(1)),
  wireMB: Number((result.wire / 2 ** 20).toFixed(1)),
  wireMBps: Number(rate(result).toFixed(2)),
  encoding: result.encoding,
  longestGap: Math.max(...result.gaps.slice(1)),
});

/**
 * A reader that takes the first piece of `mib` MiB of random bytes from the object, then stops reading for 30 seconds: how many MiB the
 * object produced meanwhile, every 5 seconds, then after the reader disconnects. An object that ran out of memory shows in the
 * platform's outcomes (`exceededMemory`); one that kept running records the disconnect (`cancelled`) in the same count.
 */
function flooded(at: (path: string) => string, mib: number) {
  return new Promise<unknown>((resolve, reject) => {
    const req = request(`${at('/flood')}&mib=${mib}`, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`/flood: ${res.statusCode}`));
      res.once('data', async () => {
        res.pause();
        const whilePaused: unknown[] = [];
        for (let turn = 0; turn < 6; turn += 1) {
          await sleep(5000);
          whilePaused.push(await untilJson(at('/stats')).catch((error: unknown) => String(error)));
        }
        req.destroy();
        await sleep(5000);
        resolve({ mib, whilePaused, afterDisconnect: await untilJson(at('/stats')).catch((error: unknown) => String(error)) });
      });
    });
    req.on('error', () => undefined);
    req.end();
  });
}

/** Each measurement, by name; PROBES=a,b runs only the named ones. */
async function speeds(at: (path: string) => string) {
  const report: Record<string, unknown> = {};
  const chosen = process.env.PROBES?.split(',');
  const run = async (key: string, measure: () => Promise<unknown>) => {
    if (!chosen || chosen.includes(key)) report[key] = await measure();
  };
  await run('fromObject', () => oneByOne(at('/chunk')));
  await run('pausedFlood', () => flooded(at, 400));
  await run('cacheMiss', () => oneByOne(at('/cached')));
  await run('cacheHit', () => oneByOne(at('/cached')));
  await run('objectStream', async () => summary(await streamed(at('/stream'))));
  await run('objectStreamJson', async () => summary(await streamed(`${at('/stream')}&type=json`)));
  await run('chainedCacheStream', async () => summary(await streamed(at('/chain'))));
  await run('chainedCacheStreamJson', async () => summary(await streamed(`${at('/chain')}&type=json`)));
  await run('objectStreamGzip', async () => summary(await streamed(`${at('/stream')}&gzip=1`)));
  await run('chainedCacheStreamGzip', async () => summary(await streamed(`${at('/chain')}&gzip=1`)));
  await run('compressedChainMiss', async () => summary(await streamed(at('/gzchain'))));
  await run('compressedChainHit', async () => summary(await streamed(at('/gzchain'))));
  await run('compressedChainPrefetch', async () => summary(await streamed(`${at('/gzchain')}&prefetch=1`)));
  await run('compressedPump', async () => summary(await streamed(`${at('/gzchain')}&pump=1`)));
  await run('compressedObjectStream', async () => summary(await streamed(at('/gzstream'))));
  return report;
}

/** How the object behaves toward a reader that pauses, one that disconnects, and a stream that ends at its budget. */
async function readers(at: (path: string) => string) {
  // A reader that stops after the first line for 30 seconds: how far the object runs ahead, and how long another request waits
  const during: Record<string, unknown>[] = [];
  const paused = await streamed(`${at('/stream')}&type=json`, {
    pause: 30_000,
    during: async () => {
      for (let turn = 0; turn < 5; turn += 1) {
        await sleep(5000);
        const sent = performance.now();
        await untilJson(at('/ping'));
        const pinged = Math.round(performance.now() - sent);
        during.push({ ...((await untilJson(at('/stats'))) as object), pingMs: pinged });
      }
    },
  });
  // A reader that disconnects after 2 lines: whether the object hears the cancel and stops producing
  await streamed(at('/stream'), { stopAfter: 2 });
  await sleep(5000);
  const first = (await untilJson(at('/stats'))) as { produced: number };
  await sleep(5000);
  const cancelled = { afterFive: first, afterTen: await untilJson(at('/stats')) };
  // A stream ending at a budget of 5 lines, the resume path a device takes
  const budget = summary(await streamed(`${at('/stream')}&lines=5`));
  return { pausedReader: { stream: summary(paused), whilePaused: during }, cancelled, budget };
}

type Invocation = {
  wallTime: number;
  cpuTime: number;
  outcome: string;
  entrypoint?: string;
  event?: { request?: { url: string } };
  executionModel: string;
};

/** The CPU and wall time the platform logged for each kind of request, from `wrangler tail` output. */
function billed(logged: string) {
  const events = [...logged.matchAll(/\{\s*"wallTime"[\s\S]*?"eventTimestamp"[\s\S]*?\n\}/g)].flatMap((match) => {
    try {
      return [JSON.parse(match[0]) as Invocation];
    } catch {
      return [];
    }
  });
  const kinds = new Map<string, { n: number; cpu: number[]; wall: number[]; outcomes: Set<string> }>();
  for (const event of events) {
    const target = event.event?.request?.url ? new URL(event.event.request.url) : undefined;
    // The variants a path takes are told apart by their flags
    const flags = ['prefetch', 'pump'].filter((flag) => target?.searchParams.has(flag)).map((flag) => ` ${flag}`);
    const path = target ? `${target.pathname}${flags.join('')}` : '(rpc)';
    const kind = `${event.executionModel}${event.entrypoint ? `:${event.entrypoint}` : ''} ${path}`;
    const entry = kinds.get(kind) ?? { n: 0, cpu: [], wall: [], outcomes: new Set() };
    entry.n += 1;
    entry.cpu.push(event.cpuTime);
    entry.wall.push(event.wallTime);
    entry.outcomes.add(event.outcome);
    kinds.set(kind, entry);
  }
  return Object.fromEntries(
    [...kinds].map(([kind, { n, cpu, wall, outcomes }]) => [
      kind,
      { n, cpuMax: Math.max(...cpu), cpuSum: cpu.reduce((a, b) => a + b, 0), wallMax: Math.max(...wall), outcomes: [...outcomes] },
    ]),
  );
}

await withWorker('stream-wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  const at = (path: string) => `${url}${path}?${new URLSearchParams({ secret })}`;
  for (let from = 0; from < rows; from += seedBatch)
    await untilJson(`${at('/seed')}&${new URLSearchParams({ from: String(from), count: String(seedBatch) })}`);
  // Every invocation the platform logs from here on, to read the CPU and wall time each kind of request is billed
  const tail = spawn(wranglerBin, ['tail', name, '--format', 'json'], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] });
  onCleanUp(() => tail.kill());
  let logged = '';
  tail.stdout?.on('data', (part: Buffer) => {
    logged += part.toString();
  });
  await sleep(5000);
  const report = { ...(await speeds(at)), ...(process.env.PROBES === undefined && (await readers(at))) };
  await sleep(15_000);
  console.log(JSON.stringify({ ...report, platform: billed(logged) }, null, 2));
});
