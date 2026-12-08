/**
 * How pull answers travel: a successful pull's body is a run of frames, each one answer's JSON text compressed as its own gzip member
 * and prefixed with the member's length (4 bytes, big-endian). Each frame is compressed once where it is made, so an answer cached for
 * many devices is never compressed again, and frames written one after another stay readable one at a time: browsers decode only the
 * first of several gzip members joined in one body, and their `DecompressionStream` refuses what follows it.
 * What this module should not know: what the answers say, or how many a body holds.
 * @see https://www.rfc-editor.org/rfc/rfc1952#section-2.2
 * @see https://compression.spec.whatwg.org/
 */

/** Content type of a body of frames: one the edge leaves uncompressed, as the frames already are. */
export const framesType = 'application/octet-stream';

/** Most bytes a frame's member, and the text it holds, may take: an answer is at most about 15 MB of text (see `chunkLimit`). */
export const frameBytes = 32 * 2 ** 20;

/**
 * Packs one answer's text as a frame. Unframing a run of frames gives back each text exactly, whatever pieces the bytes arrive in.
 * Throws on text holding a lone surrogate, which UTF-8 cannot carry (answers are JSON text, which escapes them).
 */
export async function frame(text: string) {
  if (!text.isWellFormed()) throw new TypeError('pull answer text holds a lone surrogate');
  return prefixed(new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()));
}

/** A gzip member as a frame: prefixed with its length. */
export function prefixed(member: Uint8Array) {
  const framed = new Uint8Array(4 + member.length);
  new DataView(framed.buffer).setUint32(0, member.length);
  framed.set(member, 4);
  return framed;
}

/**
 * A body of frames holding `first`, then each text `rest` produces, each produced only when the body is read past the one before it
 * (though the runtime may read ahead of the device), and sent only once `durable` settles, called after producing it: what the
 * text read must be durable before it leaves, as a response is only held until the writes before it are. Cancelling the body
 * returns `rest`.
 */
export function framed(first: string, rest: Iterator<string>, durable: () => Promise<unknown>) {
  let next: string | undefined = first;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (next !== undefined) {
          const text = next;
          next = undefined;
          return controller.enqueue(await frame(text));
        }
        const produced = rest.next();
        if (produced.done) return controller.close();
        const bytes = await frame(produced.value);
        await durable();
        controller.enqueue(bytes);
      },
      cancel() {
        rest.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Reads a body of frames one answer at a time, calling `heard` on each piece of bytes that arrives. Ends when the body ends between
 * frames; throws when it ends inside one, or when a frame's member or its text passes `frameBytes` or is not valid gzip or UTF-8.
 * Returning the iterator early cancels the body.
 */
export async function* unframe(body: ReadableStream<Uint8Array>, heard: () => void = () => undefined) {
  const reader = body.getReader();
  // Pieces read but not yet taken, kept apart until taken so a long frame is copied once
  const pieces: Uint8Array[] = [];
  let buffered = 0;
  // Reads until `bytes` are buffered: false when the body ends first
  const fill = async (bytes: number) => {
    while (buffered < bytes) {
      const part = await reader.read();
      if (part.done) return false;
      heard();
      pieces.push(part.value);
      buffered += part.value.length;
    }
    return true;
  };
  // Takes the next `bytes` buffered bytes
  const take = (bytes: number): Uint8Array<ArrayBuffer> => {
    const taken = new Uint8Array(bytes);
    for (let at = 0; at < bytes; ) {
      const piece = pieces[0] as Uint8Array;
      const used = Math.min(piece.length, bytes - at);
      taken.set(piece.subarray(0, used), at);
      at += used;
      if (used === piece.length) pieces.shift();
      else pieces[0] = piece.subarray(used);
    }
    buffered -= bytes;
    return taken;
  };
  try {
    while (await fill(1)) {
      if (!(await fill(4))) throw new Error('pull answer ended inside a frame');
      const length = new DataView(take(4).buffer).getUint32(0);
      if (length > frameBytes) throw new Error(`pull answer frame of ${length} bytes exceeds ${frameBytes}`);
      if (!(await fill(length))) throw new Error('pull answer ended inside a frame');
      yield await inflate(take(length));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** A gzip member's text, refusing more than `frameBytes` of it, so a small member cannot expand without bound. */
async function inflate(member: Uint8Array<ArrayBuffer>) {
  const packed = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(member);
      controller.close();
    },
  });
  const reader = packed.pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '';
  let bytes = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    bytes += part.value.length;
    if (bytes > frameBytes) {
      await reader.cancel();
      throw new Error(`pull answer frame holds more than ${frameBytes} bytes of text`);
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return text + decoder.decode();
}
