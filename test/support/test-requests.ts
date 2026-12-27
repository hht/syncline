import { gunzipSync, gzipSync } from 'node:zlib';
import { type frame, framesType, prefixed } from '../../src/protocol/frames.ts';
import { continued, parsePullBody, parsePullRequest, pullURL } from '../../src/protocol/pull-url.ts';
import type { Watch } from './test-sockets.ts';
import { type Message, pullMessage } from './test-trace.ts';

// Deterministic simulation HTTP pull pipeline (complement of Network): queued requests,
// computing responses, in-flight delivery, and faults scheduled by pseudo-random picker.
// A successful response streams as the cloud's does: after an intermediate chunk it stays open, and either answers the pull the
// device would send next (Continued in model/Private.tla) or ends, as at the cloud's budget.

/**
 * Decompresses gzip in the stream's own callbacks. The simulation's clock moves only once nothing is pending, which it can tell only of
 * work done in promise callbacks: the runtime's `DecompressionStream` finishes on another thread, so a device would time out its pull
 * while the answer decompressed.
 */
class Gunzip extends TransformStream<Uint8Array, Uint8Array> {
  constructor() {
    const parts: Uint8Array[] = [];
    super({
      transform: (part) => {
        parts.push(part);
      },
      flush: (controller) => controller.enqueue(new Uint8Array(gunzipSync(Buffer.concat(parts)))),
    });
  }
}
globalThis.DecompressionStream = Gunzip as unknown as typeof DecompressionStream;

/** A frame holding `text` ({@link frame} makes the same), made at once so delivery stays in the picker's order. */
const frameOf = (text: string) => prefixed(gzipSync(text));

/** A successful pull response holding `texts` as its answers, ending after the last. */
export const framedResponse = (...texts: string[]) =>
  new Response(
    // A stream of bytes already in hand, rather than a Blob, whose reads finish outside promise callbacks
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const text of texts) controller.enqueue(frameOf(text));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': framesType } },
  );

/** A successful pull response holding `texts` as its answers, then failing as a dropped connection does once the device reads past them. */
export const droppedResponse = (...texts: string[]) => {
  const frames = texts.map(frameOf);
  return new Response(
    // Each read pulls one frame, so the device has every answer before the failure reaches it
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = frames.shift();
          if (next) controller.enqueue(next);
          else controller.error(new Error('connection lost'));
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'Content-Type': framesType } },
  );
};

/** The pull a device sends after an intermediate chunk whose `next` is `cursor`, answering `request` (`continued`). */
function continuation(request: Pick<Pull, 'url' | 'body'>, cursor: string): Pick<Pull, 'url' | 'body'> {
  if (request.body !== undefined) return { url: request.url, body: JSON.stringify(continued(parsePullBody(request.body), cursor)) };
  const url = new URL(request.url);
  return { url: pullURL(`${url.origin}${url.pathname}`, continued(parsePullRequest(url), cursor)), body: undefined };
}

/** Corrupted payload marker: invalid JSON. */
export const garbled = 'garbled{';

/** HTTP pull request descriptor. */
export type Pull = {
  device: number;
  token: string;
  url: string;
  /** POST body for private space; undefined for shared space GET. */
  body: string | undefined;
  schema: string | undefined;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  /** Trace validation: marked gone if dropped in model so subsequent computation is untracked. */
  gone?: true;
  /** Computed response in transit; message holds model representation (undefined for error responses). */
  answer?: { status: number; body: string | null; message: Message | undefined };
  /** A successful response arrived: its body, open while it may answer more. */
  open?: ReadableStreamDefaultController<Uint8Array>;
  /** The name of the subscription a shared response's first answer was computed with, which its later answers keep. */
  subscription?: string;
};

/** Cloud response generator for a request. */
export type Answer = (request: Pick<Pull, 'token' | 'url' | 'body' | 'schema' | 'subscription'>) => {
  status: number;
  body: string | null;
};

export class Requests {
  #requests: Pull[] = [];
  readonly #pick: <T>(items: T[]) => T | undefined;
  readonly #answer: Answer;
  readonly #watch: Watch;

  constructor(pick: <T>(items: T[]) => T | undefined, answer: Answer, watch: Watch) {
    this.#pick = pick;
    this.#answer = answer;
    this.#watch = watch;
  }

  /** Connection mock fetch: executes HTTP pull for device index. */
  fetch(
    device: number,
    url: string,
    { headers, body, signal }: { headers: { Authorization: string; 'Syncline-Schema'?: string }; body?: string; signal?: AbortSignal },
  ) {
    return new Promise<Response>((resolve, reject) => {
      // Supersedes in-flight request for same device on invalidated connection.
      for (const other of this.#requests) if (other.device === device) this.#dropped(other);
      this.#watch.trace?.('PullReq', device);
      this.#watch.seams?.request(device, url, body);
      const request: Pull = {
        device,
        token: headers.Authorization.replace(/^Bearer /, ''),
        url,
        body,
        schema: headers['Syncline-Schema'],
        resolve,
        reject,
      };
      this.#requests.push(request);
      // Abort handling (timeout, stop): cancels request with AbortError.
      signal?.addEventListener('abort', () => {
        if (!this.#requests.includes(request)) return;
        this.#requests = this.#requests.filter((other) => other !== request);
        this.#dropped(request);
        const aborted = new DOMException('request aborted', 'AbortError');
        // Aborting errors the body of a response already received, as fetch does
        if (request.open) request.open.error(aborted);
        else reject(aborted);
      });
    });
  }

  /** Whether uncomputed or in-flight responses exist. */
  unanswered() {
    return this.#requests.some(({ answer }) => !answer);
  }

  answered() {
    return this.#requests.some(({ answer }) => answer);
  }

  /** Computes response for pending request; response enters transit (arrive) reflecting state at compute time. */
  respond() {
    const request = this.#pick(this.#requests.filter(({ answer }) => !answer));
    if (!request) return;
    // An open response answers the pull the device would send next, or ends as at the cloud's budget
    if (request.open && this.#pick([true, false])) return this.#end(request);
    const answer = this.#answer(request);
    this.#watch.seams?.response(request, answer);
    const message = pullMessage(answer.status, answer.body ?? '');
    // Successful pulls map to HandlePull in model; error responses (version, auth, schema) map to Drop.
    if (message && !request.gone) this.#watch.trace?.('HandlePull', request.device, { message });
    else this.#dropped(request);
    request.answer = { ...answer, message };
  }

  /** Delivers in-flight response to device. */
  arrive() {
    const request = this.#pick(this.#requests.filter(({ answer }) => answer));
    if (!request?.answer) return;
    this.#requests = this.#requests.filter((other) => other !== request);
    const { status, body, message } = request.answer;
    // Corrupted responses cannot be parsed by device; mapped as Drop in model.
    if (message && !request.gone) this.#watch.trace?.(body === garbled ? 'Drop' : 'Recv', request.device, { message });
    if (status !== 200) return this.#failed(request, new Response(body, { status }));
    if (!request.open)
      request.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              request.open = controller;
            },
          }),
          { headers: { 'Content-Type': framesType } },
        ),
      );
    request.open?.enqueue(frameOf(body ?? ''));
    const next = message?.t === 'chunk' && body !== garbled ? (JSON.parse(body ?? '') as { next: string }).next : undefined;
    if (next === undefined) return this.#end(request);
    // Stays open for the pull the device would send next
    Object.assign(request, continuation(request, next), { answer: undefined });
    this.#requests.push(request);
  }

  /**
   * Delivers a failed status: a failing pull answered from an open response ends it as the cloud does, a shared space's entry Worker
   * between answers, the device then sending that pull itself, and a private space, which checks a pull only as its response starts,
   * by breaking it.
   */
  #failed(request: Pull, response: Response) {
    if (!request.open) return request.resolve(response);
    if (request.body === undefined) return request.open.close();
    request.open.error(new TypeError('network connection lost'));
  }

  /** Ends an open response between answers. */
  #end(request: Pull) {
    this.#requests = this.#requests.filter((other) => other !== request);
    request.open?.close();
  }

  /** In-flight 200 OK responses eligible for corruption. */
  responses() {
    return this.#requests.filter(({ answer }) => answer?.status === 200);
  }

  /** Corrupts an in-flight response body. */
  garble(request: Pull) {
    request.answer = { ...(request.answer as NonNullable<Pull['answer']>), body: garbled };
  }

  /** Fails random pending request. */
  failOne() {
    this.#fail(this.#pick(this.#requests));
  }

  /** Fails all pending requests for given device (process exit). */
  failAll(device: number) {
    for (const request of this.#requests.filter((request) => request.device === device)) this.#fail(request);
  }

  /**
   * Drops request from active processing (failure, connection superseded);
   * recorded as Drop in model trace.
   */
  #dropped(request: Pull) {
    if (request.gone) return;
    request.gone = true;
    if (request.answer && !request.answer.message) return;
    this.#watch.trace?.('Drop', request.device, { message: request.answer?.message ?? { t: 'pullreq' } });
  }

  #fail(request: Pull | undefined) {
    if (!request) return;
    this.#requests = this.#requests.filter((other) => other !== request);
    this.#dropped(request);
    if (request.open) request.open.error(new TypeError('network connection lost'));
    else request.reject(new TypeError('fetch failed'));
  }
}
