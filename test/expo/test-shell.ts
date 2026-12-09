import { expect } from 'vitest';
import { type Fetch, type Input, receiveTimeout, Shell } from '../../src/expo/shell.ts';
import { framesType } from '../../src/protocol/frames.ts';
import { flush } from '../support/test-drive.ts';

// A shell driving a mock core, with manual timers and responses streamed piece by piece, for the shell tests.

/** Manual timer mock where armed contains active uncancelled callbacks. */
export function timers() {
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
export function streamed() {
  const { promise: started, resolve } = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream<Uint8Array>({ start: resolve });
  return {
    response: new Response(body, { headers: { 'Content-Type': framesType } }),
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
export function shell(fetch: Fetch, schedule: (run: () => void, delay: number) => () => void) {
  const received: Input[] = [];
  let signal: AbortSignal | undefined;
  const core = {
    control(text: string) {
      const input = JSON.parse(text) as Input;
      if (input.type === 'go') return JSON.stringify([{ type: 'fetch', request: 1, url: 'https://sync.test/space', headers: {} }]);
      if (input.type === 'stop') return JSON.stringify([{ type: 'abort', request: 1 }]);
      if (input.type === 'more') return JSON.stringify([{ type: 'read', request: 1 }]);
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
