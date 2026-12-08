import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

// Ephemeral Worker for stream.ts (deployed by deploy.ts, deleted when finished): a Durable Object holding rows of about 700 bytes of
// JSON each, read in primary-key chunks of about 1,000,000 characters, served one chunk per request (as pulls are today), as one
// streamed response from the object, or as one streamed response the entry Worker chains from chunks Workers Cache holds.
// Requests carry ?secret=<SECRET>.

type Env = { PROBE: DurableObjectNamespace<StreamProbe>; SECRET: string };

const chunkChars = 1_000_000;
const batchRows = 500;

/** Pseudo-random text of `length` characters from `seed`, words from a small vocabulary so gzip compresses it as it does real rows. */
function words(seed: number, length: number) {
  const vocabulary = ['set', 'rest', 'reps', 'weight', 'tempo', 'note', 'barbell', 'squat', 'press', 'row', 'pull', 'curl', 'warmup'];
  let text = '';
  for (let state = seed; text.length < length; state = (state * 1103515245 + 12345) >>> 0)
    text += `${vocabulary[state % vocabulary.length]} ${state % 1000} `;
  return text.slice(0, length);
}

/**
 * A streamed answer: ?type=json is a content type Cloudflare's edge compresses, x-ndjson one it does not; ?gzip=1 compresses here and
 * passes the bytes through the edge as they are.
 * @see https://developers.cloudflare.com/speed/optimization/content/compression/
 * @see https://developers.cloudflare.com/workers/runtime-apis/response/#parameters (encodeBody)
 */
function typed(url: URL, body: ReadableStream<Uint8Array>) {
  const type = url.searchParams.get('type') === 'json' ? 'application/json' : 'application/x-ndjson';
  if (url.searchParams.get('gzip') !== '1') return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'no-store' } });
  return new Response(body.pipeThrough(new CompressionStream('gzip')), {
    headers: { 'Content-Type': type, 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' },
    encodeBody: 'manual',
  } as ResponseInit);
}

/** A row's id: zero-padded so text order is numeric order. */
const idOf = (n: number) => `row-${String(n).padStart(8, '0')}-${(n * 2654435761).toString(16).padStart(8, '0')}`;

export class StreamProbe extends DurableObject<Env> {
  /** What the open stream has done: chunks produced, whether it was cancelled, the last time it produced. */
  #stream = { produced: 0, cancelled: false, at: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS r (id TEXT PRIMARY KEY, a TEXT, b TEXT, c INTEGER, d REAL, e TEXT) WITHOUT ROWID');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS pings (at INTEGER PRIMARY KEY)');
  }

  /** Inserts rows from..from+count-1. */
  seed(from: number, count: number) {
    for (let n = from; n < from + count; n += 1)
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO r VALUES (?, ?, ?, ?, ?, ?)',
        idOf(n),
        words(n, 280),
        words(n * 7 + 1, 200),
        n,
        n / 3,
        JSON.stringify({ kind: 'probe', n }),
      );
    return (this.ctx.storage.sql.exec('SELECT count(*) AS n FROM r').one() as { n: number }).n;
  }

  /** One chunk after key `after` (exclusive): ops in the shape of today's pull chunks, and the key it stopped at. */
  #chunk(after: string) {
    const ops: string[] = [];
    let chars = 0;
    let last = after;
    while (chars < chunkChars) {
      const rows = this.ctx.storage.sql.exec('SELECT * FROM r WHERE id > ? ORDER BY id LIMIT ?', last, batchRows).toArray();
      if (rows.length === 0) break;
      for (const row of rows) {
        const op = JSON.stringify({ op: 'put', table: 'r', key: { id: row.id }, row });
        ops.push(op);
        chars += op.length;
        last = String(row.id);
        if (chars >= chunkChars) break;
      }
    }
    const done = ops.length === 0 || chars < chunkChars;
    return {
      text: `{"patch":[${ops.join(',')}]${done ? ',"cookie":1' : `,"next":${JSON.stringify(last)}`}}`,
      next: done ? undefined : last,
    };
  }

  /** The private space shape: each chunk compressed as its own gzip member as it is read, from key `from` on, so every line leaves at once. */
  #gzstream(from: string) {
    let after: string | undefined = from;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (after === undefined) return controller.close();
          const { text, next } = this.#chunk(after);
          after = next;
          const member = new Blob([text, '\n']).stream().pipeThrough(new CompressionStream('gzip'));
          controller.enqueue(new Uint8Array(await new Response(member).arrayBuffer()));
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' },
      encodeBody: 'manual',
    } as ResponseInit);
  }

  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === '/chunk') {
      const { text, next } = this.#chunk(url.searchParams.get('after') ?? '');
      return new Response(text, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ...(next && { 'Probe-Next': next }) },
      });
    }
    if (url.pathname === '/gzchunk') {
      // A chunk compressed once as its own gzip member, ending in a newline, kept as opaque bytes (no Content-Encoding, which the
      // runtime would decode between Workers): members joined one after another decode as one stream of lines
      // @see https://www.rfc-editor.org/rfc/rfc1952#section-2.2
      const { text, next } = this.#chunk(url.searchParams.get('after') ?? '');
      const body = new Blob([text, '\n']).stream().pipeThrough(new CompressionStream('gzip'));
      return new Response(body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600',
          ...(next && { 'Probe-Next': next }),
        },
      });
    }
    if (url.pathname === '/gzstream') return this.#gzstream(url.searchParams.get('after') ?? '');
    if (url.pathname === '/stream') {
      // At most `lines` chunks, then the stream ends with the last one's next: the resume path a budget takes.
      const lines = Number(url.searchParams.get('lines') ?? Infinity);
      let after: string | undefined = url.searchParams.get('after') ?? '';
      this.#stream = { produced: 0, cancelled: false, at: Date.now() };
      const state = this.#stream;
      const encoder = new TextEncoder();
      // highWaterMark 0: pull() runs only when the reader wants more, so a slow device holds the object to about one chunk in memory
      // @see https://streams.spec.whatwg.org/#rs-constructor
      const body = new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            if (after === undefined || state.produced >= lines) return controller.close();
            const { text, next } = this.#chunk(after);
            state.produced += 1;
            state.at = Date.now();
            after = next;
            controller.enqueue(encoder.encode(`${text}\n`));
          },
          cancel: () => {
            state.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return typed(url, body);
    }
    if (url.pathname === '/stats') return Response.json(this.#stream);
    if (url.pathname === '/ping') {
      const started = Date.now();
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO pings VALUES (?)', started);
      return Response.json({ at: started });
    }
    return new Response(null, { status: 404 });
  }
}

/** Cached entrypoint for chunks, as SynclineSharedEntry is: Workers Cache answers repeated URLs without reaching the object. */
export class ChunkEntry extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return this.env.PROBE.getByName('probe').fetch(request);
  }
}

/**
 * Writes the chunks `fetchAfter` answers, from key `after` on, into `writable` one after another, each followed by `separator`:
 * `prefetch` fetches the next chunk as soon as one's headers name it. pipeTo copies natively, not through this isolate's JavaScript.
 */
async function chained(
  writable: WritableStream<Uint8Array>,
  after: string,
  fetchAfter: (after: string) => Promise<Response>,
  { separator, prefetch = false }: { separator?: Uint8Array; prefetch?: boolean },
) {
  try {
    for (let pending: Promise<Response> | undefined = fetchAfter(after); pending; ) {
      const response: Response = await pending;
      const following: string | null = response.headers.get('Probe-Next');
      const next = following === null ? undefined : () => fetchAfter(following);
      pending = prefetch ? next?.() : undefined;
      await (response.body as ReadableStream<Uint8Array>).pipeTo(writable, { preventClose: true });
      if (separator) {
        const writer = writable.getWriter();
        await writer.write(separator);
        writer.releaseLock();
      }
      if (!prefetch) pending = next?.();
    }
    await writable.close();
  } catch (error) {
    await writable.abort(error);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.searchParams.get('secret') !== env.SECRET) return new Response(null, { status: 403 });
    const probe = env.PROBE.getByName('probe');
    if (url.pathname === '/seed') {
      const from = Number(url.searchParams.get('from'));
      const count = Number(url.searchParams.get('count'));
      return Response.json({ rows: await probe.seed(from, count) });
    }
    const entry = (ctx as unknown as { exports: { ChunkEntry: (options: { props: object }) => Fetcher } }).exports.ChunkEntry({
      props: {},
    });
    // The cache key is the URL without the secret, as forwardShared strips the token
    const chunkRequest = (after: string) => new Request(`${url.origin}/chunk?${new URLSearchParams({ after })}`);
    if (url.pathname === '/cached') {
      const response = await entry.fetch(chunkRequest(url.searchParams.get('after') ?? ''));
      const answer = new Response(response.body, response);
      answer.headers.set('Cache-Control', 'no-store');
      return answer;
    }
    if (url.pathname === '/chain') {
      // Chains cached chunks into one streamed response: each chunk is still its own cache entry, shared by every device
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const fetchAfter = (after: string) => entry.fetch(chunkRequest(after));
      ctx.waitUntil(chained(writable, url.searchParams.get('after') ?? '', fetchAfter, { separator: new TextEncoder().encode('\n') }));
      return typed(url, readable);
    }
    if (url.pathname === '/gzchain') {
      // Joins compressed cached chunks byte for byte: nothing is compressed here, and each chunk is compressed once for every device
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const fetchAfter = (after: string) => entry.fetch(new Request(`${url.origin}/gzchunk?${new URLSearchParams({ after })}`));
      // ?prefetch=1 asks for the next chunk as soon as this one's headers name it, overlapping lookups with copying
      ctx.waitUntil(
        chained(writable, url.searchParams.get('after') ?? '', fetchAfter, { prefetch: url.searchParams.get('prefetch') === '1' }),
      );
      return new Response(readable, {
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' },
        encodeBody: 'manual',
      } as ResponseInit);
    }
    return probe.fetch(request);
  },
};
