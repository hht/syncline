import { gzipSync } from 'node:zlib';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { frame, frameBytes, framed, prefixed, unframe } from '../../src/protocol/frames.ts';

// A successful pull's body is a run of frames, each an answer compressed alone, read back one answer at a time.

/** A body delivering `bytes` in pieces cut at `cuts` (offsets into the bytes), recording whether it was cancelled. */
function body(bytes: Uint8Array, cuts: number[] = []) {
  const at = [...new Set([0, ...cuts.filter((cut) => cut > 0 && cut < bytes.length), bytes.length])].sort((a, b) => a - b);
  const state = { cancelled: false };
  let next = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next + 1 >= at.length) return controller.close();
      controller.enqueue(bytes.slice(at[next], at[next + 1]));
      next += 1;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

const joined = (parts: Uint8Array[]) => {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};

const read = async (stream: ReadableStream<Uint8Array>) => {
  const texts: string[] = [];
  for await (const text of unframe(stream)) texts.push(text);
  return texts;
};

test('unframing gives back every framed text exactly, whatever pieces the bytes arrive in', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.string({ unit: 'grapheme' }), { maxLength: 5 }),
      fc.array(fc.nat(), { maxLength: 20 }),
      async (texts, cuts) => {
        const bytes = joined(await Promise.all(texts.map(frame)));
        expect(
          await read(
            body(
              bytes,
              cuts.map((cut) => cut % (bytes.length + 1)),
            ).stream,
          ),
        ).toEqual(texts);
      },
    ),
  );
});

test('a text opening with a byte order mark keeps it', async () => {
  expect(await read(body(await frame('\uFEFF{}')).stream)).toEqual(['\uFEFF{}']);
});

test('a body cut inside a frame is refused, wherever the cut falls', async () => {
  const bytes = joined([await frame('{"first":1}'), await frame('{"second":2}')]);
  const first = (await frame('{"first":1}')).length;
  for (let end = 1; end < bytes.length; end++) {
    const cut = read(body(bytes.slice(0, end)).stream);
    if (end === first) await expect(cut).resolves.toEqual(['{"first":1}']);
    else await expect(cut).rejects.toThrow('pull answer ended inside a frame');
  }
});

test('a frame longer than frameBytes is refused before its bytes are read', async () => {
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, frameBytes + 1);
  await expect(read(body(header).stream)).rejects.toThrow(`pull answer frame of ${frameBytes + 1} bytes exceeds ${frameBytes}`);
});

test('a frame whose text passes frameBytes is refused, however small its member', async () => {
  const bomb = gzipSync(new Uint8Array(frameBytes + 1));
  expect(bomb.length).toBeLessThan(frameBytes / 100);
  await expect(read(body(prefixed(bomb)).stream)).rejects.toThrow(`pull answer frame holds more than ${frameBytes} bytes of text`);
});

test('frames holding text that is not gzip, or gzip of text that is not UTF-8, are refused', async () => {
  await expect(read(body(prefixed(new TextEncoder().encode('{"plain":true}'))).stream)).rejects.toThrow();
  await expect(read(body(prefixed(gzipSync(new Uint8Array([0xff, 0xfe])))).stream)).rejects.toThrow();
});

test('text holding a lone surrogate is refused, as UTF-8 cannot carry it', async () => {
  await expect(frame('{"a":"\uD800"}')).rejects.toThrow('pull answer text holds a lone surrogate');
});

test('an empty body holds no frames, and leaving early cancels the body', async () => {
  expect(await read(body(new Uint8Array(0)).stream)).toEqual([]);
  const first = await frame('one');
  // Cut between the frames, so the body is still open when the reader leaves
  const { stream, state } = body(joined([first, await frame('two')]), [first.length]);
  for await (const text of unframe(stream)) {
    expect(text).toBe('one');
    break;
  }
  expect(state.cancelled).toBe(true);
});

test('a body of frames sends each text after the first only once what it read is durable, and letting go of it returns the rest', async () => {
  let returned = false;
  let asked = 0;
  let askedBeforeTwo: number | undefined;
  const rest = (function* () {
    try {
      // What the text reads must be read before durability is asked for, so every write it saw is covered
      askedBeforeTwo = asked;
      yield 'two';
      yield 'three';
    } finally {
      returned = true;
    }
  })();
  const durable = Promise.withResolvers<void>();
  const answers = unframe(
    framed('one', rest, () => {
      asked += 1;
      return durable.promise;
    }),
  );
  expect((await answers.next()).value).toBe('one');
  const second = answers.next();
  await vi.waitFor(() => expect(asked).toBe(1));
  const held = await Promise.race([second.then(() => 'sent'), new Promise((resolve) => setTimeout(() => resolve('held'), 50))]);
  expect(held).toBe('held');
  durable.resolve();
  expect([(await second).value, askedBeforeTwo]).toEqual(['two', 0]);
  await answers.return(undefined);
  expect(returned).toBe(true);
});
