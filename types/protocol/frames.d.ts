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
export declare const framesType = "application/octet-stream";
/** Most bytes a frame's member, and the text it holds, may take: an answer is at most about 15 MB of text (see `chunkLimit`). */
export declare const frameBytes: number;
/**
 * Packs one answer's text as a frame. Unframing a run of frames gives back each text exactly, whatever pieces the bytes arrive in.
 * Throws on text holding a lone surrogate, which UTF-8 cannot carry (answers are JSON text, which escapes them).
 */
export declare function frame(text: string): Promise<Uint8Array<ArrayBuffer>>;
/** A gzip member as a frame: prefixed with its length. */
export declare function prefixed(member: Uint8Array): Uint8Array<ArrayBuffer>;
/**
 * A body of frames holding each text `answers` produces, each asked for only when the body is read past the one before it (though the
 * runtime may read ahead of the device). Cancelling the body returns `answers`.
 */
export declare function framed(answers: AsyncIterator<string>): ReadableStream<Uint8Array<ArrayBufferLike>>;
/**
 * Reads a body of frames one answer at a time, calling `heard` on each piece of bytes that arrives. Ends when the body ends between
 * frames; throws when it ends inside one, or when a frame's member or its text passes `frameBytes` or is not valid gzip or UTF-8.
 * Returning the iterator early cancels the body.
 */
export declare function unframe(body: ReadableStream<Uint8Array>, heard?: () => void): AsyncGenerator<string, void, unknown>;
/**
 * The text `reader` reads to its end, calling `heard` on each piece of bytes that arrives. Cancels it and throws `refusal` once more than
 * `frameBytes` arrived, so nothing it reads can fill the memory.
 */
export declare function boundedText(reader: ReadableStreamDefaultReader<Uint8Array>, decoder: TextDecoder, refusal: string, heard?: () => void): Promise<string>;
//# sourceMappingURL=frames.d.ts.map