import { expect, test } from 'vitest';
import { type Fetch, type Input, receiveTimeout, Shell } from '../../src/expo/shell.ts';
import { flush } from '../support/test-drive.ts';

// Verifies HTTP request execution on behalf of core: resets inactivity timer on each chunk and aborts stalled or cancelled requests.
// Events of a request or socket the core let go of do not reach it.

/** Manual timer mock where armed contains active uncancelled callbacks. */
function timers() {
  const armed = new Set<() => void>();
  const schedule = (run: () => void, delay: number) => {
    expect(delay).toBe(receiveTimeout);
    armed.add(run);
    return () => armed.delete(run);
  };
  const fire = () => {
    const [run] = armed;
    armed.delete(run as () => void);
    run?.();
  };
  return { armed, schedule, fire };
}

/** Mock streaming response where chunks are pushed incrementally and terminated by close. */
function streamed() {
  const { promise: started, resolve } = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream<Uint8Array>({ start: resolve });
  return {
    response: new Response(body),
    push: async (text: string | Uint8Array) => {
      (await started).enqueue(typeof text === 'string' ? new TextEncoder().encode(text) : text);
      await flush();
    },
    close: async () => {
      (await started).close();
      await flush();
    },
  };
}

/**
 * Test shell with mock core: emits fetch request 1 on 'go', aborts on 'stop', and records subsequent inputs in received.
 * signal captures the abort signal passed to fetch.
 */
function shell(fetch: Fetch, schedule: (run: () => void, delay: number) => () => void) {
  const received: Input[] = [];
  let signal: AbortSignal | undefined;
  const core = {
    control(text: string) {
      const input = JSON.parse(text) as Input;
      if (input.type === 'go') return JSON.stringify([{ type: 'fetch', request: 1, url: 'https://sync.test/space', headers: {} }]);
      if (input.type === 'stop') return JSON.stringify([{ type: 'abort', request: 1 }]);
      received.push(input);
      return '[]';
    },
  };
  const outer = new Shell(
    core,
    {
      fetch: (url, init) => {
        signal = init.signal;
        return fetch(url, init);
      },
      schedule,
    },
    () => undefined,
  );
  outer.send({ type: 'go' });
  return { received, send: (input: Input) => outer.send(input), signal: () => signal };
}

test('streaming response resets inactivity timer on each received chunk and completes without lingering timers', async () => {
  const { armed, schedule } = timers();
  const { response, push, close } = streamed();
  const { received } = shell(async () => response, schedule);
  // Each chunk replaces the armed timer with a fresh one.
  let before = [...armed];
  await push('{"patch":');
  expect(armed.size).toBe(1);
  expect([...armed]).not.toEqual(before);
  before = [...armed];
  await push('[]}');
  expect(armed.size).toBe(1);
  expect([...armed]).not.toEqual(before);
  await close();
  expect(received).toEqual([{ type: 'response', request: 1, status: 200, body: '{"patch":[]}' }]);
  expect(armed.size).toBe(0);
});

test('aborts request on timeout if response headers stall or stream pauses mid-transfer, reporting failure to core', async () => {
  const silent = timers();
  const never = shell(() => Promise.withResolvers<Response>().promise, silent.schedule);
  silent.fire();
  await flush();
  expect(never.received).toEqual([{ type: 'failed', id: 1, error: expect.stringContaining('Pull timed out') }]);
  expect(never.signal()?.aborted).toBe(true);

  const stalled = timers();
  const { response, push } = streamed();
  const half = shell(async () => response, stalled.schedule);
  await push('{"patch":');
  stalled.fire();
  await flush();
  expect(half.received).toEqual([{ type: 'failed', id: 1, error: expect.stringContaining('Pull timed out') }]);
});

test('a fetch ignoring the abort that answers after the timeout leaves no timer armed and reports nothing more', async () => {
  const { armed, schedule, fire } = timers();
  const late = Promise.withResolvers<Response>();
  const { received } = shell(() => late.promise, schedule);
  fire();
  await flush();
  late.resolve(new Response('{"patch":[]}'));
  await flush();
  expect([received, armed.size]).toEqual([[{ type: 'failed', id: 1, error: expect.stringContaining('Pull timed out') }], 0]);
});

test('a request rejected with a value that is not an Error reports that value as text', async () => {
  const { schedule } = timers();
  const { received } = shell(() => Promise.reject('offline'), schedule);
  await flush();
  expect(received).toEqual([{ type: 'failed', id: 1, error: 'offline' }]);
});

test('stream decoder decodes multibyte UTF-8 characters split across chunk boundaries', async () => {
  const { schedule } = timers();
  const { response, push, close } = streamed();
  const { received } = shell(async () => response, schedule);
  const bytes = new TextEncoder().encode('{"note":"🎉"}');
  await push(bytes.slice(0, 10));
  await push(bytes.slice(10));
  await close();
  expect(received).toEqual([expect.objectContaining({ body: '{"note":"🎉"}' })]);
});

test('aborts fetch when core cancels request mid-stream on disconnect and drops remaining response', async () => {
  const { schedule } = timers();
  const { response, push, close } = streamed();
  const { received, send, signal } = shell(async () => response, schedule);
  await push('{"patch":');
  send({ type: 'stop' });
  await flush();
  expect(signal()?.aborted).toBe(true);
  // This fetch ignores the abort, as a response already buffered would: it completes all the same.
  await push('[]}');
  await close();
  expect(received).toEqual([]);
});

test('socket events reach the core until it disconnects the socket, and none after', () => {
  const received: Input[] = [];
  const sockets: WebSocket[] = [];
  const script: Record<string, unknown> = {
    dial: { type: 'connect', socket: 2, url: 'wss://sync.test/space', protocols: [] },
    hang: { type: 'disconnect', socket: 2 },
  };
  const outer = new Shell(
    {
      control(text: string) {
        const input = JSON.parse(text) as Input;
        if (input.type in script) return JSON.stringify([script[input.type]]);
        received.push(input);
        return '[]';
      },
    },
    { socket: () => sockets[sockets.push({ close: () => undefined } as unknown as WebSocket) - 1] as WebSocket },
    () => undefined,
  );
  outer.send({ type: 'dial' });
  const [socket] = sockets;
  socket?.onopen?.({} as Event);
  outer.send({ type: 'hang' });
  socket?.onmessage?.({ data: 'late' } as MessageEvent);
  socket?.onclose?.({ code: 1006, reason: '' } as CloseEvent);
  expect(received).toEqual([{ type: 'opened', socket: 2 }]);
});

test('after close, inputs no longer reach the core: calls are answered "Local database is closed", other inputs are dropped', () => {
  const inputs: string[] = [];
  const delivered: unknown[] = [];
  const closed = new Shell(
    {
      control(text: string) {
        inputs.push(text);
        return '[]';
      },
    },
    {},
    (instructions) => delivered.push(...instructions),
  );
  closed.close();
  closed.send({ type: 'query', id: 3 });
  closed.send({ type: 'token', request: 1, token: 't' });
  expect(inputs).toEqual([]);
  expect(delivered).toEqual([{ type: 'reply', id: 3, error: { message: 'Local database is closed' } }]);
});

test('the wait for a body starts when its headers arrive, and a request keeps its method', async () => {
  const { armed, schedule } = timers();
  const answered = Promise.withResolvers<Response>();
  let method: string | undefined;
  const core = {
    control(text: string) {
      const input = JSON.parse(text) as Input;
      return input.type === 'go'
        ? JSON.stringify([{ type: 'fetch', request: 1, url: 'https://sync.test/space', method: 'POST', headers: {}, body: '{}' }])
        : '[]';
    },
  };
  const fetch: Fetch = (_, init) => {
    method = init.method;
    return answered.promise;
  };
  const outer = new Shell(core, { fetch, schedule }, () => undefined);
  outer.send({ type: 'go' });
  expect(method).toBe('POST');
  const before = [...armed];
  answered.resolve(streamed().response);
  await flush();
  expect(armed.size).toBe(1);
  expect([...armed]).not.toEqual(before);
});

test('closing cancels timers, closes sockets, and aborts requests, which then report nothing', async () => {
  const { armed, schedule } = timers();
  let signal: AbortSignal | undefined;
  let closedSockets = 0;
  const delivered: unknown[] = [];
  const script = [
    { type: 'connect', socket: 2, url: 'wss://sync.test/space', protocols: [] },
    { type: 'fetch', request: 1, url: 'https://sync.test/space', headers: {} },
    { type: 'schedule', timer: 3, delay: receiveTimeout },
  ];
  const outer = new Shell(
    { control: (text: string) => ((JSON.parse(text) as Input).type === 'go' ? JSON.stringify(script) : '[]') },
    {
      socket: () => ({ close: () => (closedSockets += 1) }) as unknown as WebSocket,
      fetch: (_, init) => {
        signal = init.signal;
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      },
      schedule,
    },
    (instructions) => delivered.push(...instructions),
  );
  outer.send({ type: 'go' });
  expect(armed.size).toBe(2);
  outer.close();
  // The aborted request lets go of its own timer once its fetch rejects.
  await flush();
  expect([armed.size, closedSockets, signal?.aborted]).toEqual([0, 1, true]);
  // The aborted request reports nothing, not even as a reply to a call of the same number.
  expect(delivered).toEqual([]);
});

// Timer, request, and socket numbers never come back, so an entry kept after its end only grows: close shows it, ending it again.
test('a timer that fired or was cancelled, a socket the cloud closed, and an answered request are let go: close ends none of them again', async () => {
  const cancels = new Map<number, number>();
  const runs = new Map<number, () => void>();
  let socket: { onclose?: (event: { code: number; reason: string }) => void; closes: number } | undefined;
  let signal: AbortSignal | undefined;
  const script: Record<string, unknown[]> = {
    go: [
      { type: 'connect', socket: 2, url: 'wss://sync.test/space', protocols: [] },
      { type: 'fetch', request: 1, url: 'https://sync.test/space', headers: {} },
      { type: 'schedule', timer: 3, delay: 10 },
      { type: 'schedule', timer: 4, delay: 10 },
    ],
    drop: [{ type: 'cancel', timer: 4 }],
  };
  const outer = new Shell(
    { control: (text: string) => JSON.stringify(script[(JSON.parse(text) as Input).type] ?? []) },
    {
      socket: () => {
        const opened = {
          closes: 0,
          close: () => {
            opened.closes += 1;
          },
        };
        socket = opened;
        return opened as unknown as WebSocket;
      },
      fetch: async (_, init) => {
        signal = init.signal;
        return new Response('ok');
      },
      schedule: (run, delay) => {
        const timer = delay === 10 ? (runs.has(3) ? 4 : 3) : 0;
        runs.set(timer, run);
        return () => cancels.set(timer, (cancels.get(timer) ?? 0) + 1);
      },
    },
    () => undefined,
  );
  outer.send({ type: 'go' });
  runs.get(3)?.();
  outer.send({ type: 'drop' });
  socket?.onclose?.({ code: 1000, reason: '' });
  await flush();
  outer.close();
  expect([cancels.get(3), cancels.get(4), socket?.closes, signal?.aborted]).toEqual([undefined, 1, 0, false]);
});
