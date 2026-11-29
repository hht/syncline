// What Durable Object SQL binds each kind of JavaScript value as, checked in workerd; the Node cloud double must bind the same.
// @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/sql.h#L29 (a bound value is bytes, text, or a double)

/** A value, and what `SELECT typeof(?), quote(?)` reads back for it, or the message binding it throws. */
export const bindings: [value: unknown, read: { type: string; quoted: string } | { throws: string }][] = [
  [5, { type: 'real', quoted: '5.0' }],
  ['5', { type: 'text', quoted: "'5'" }],
  [null, { type: 'null', quoted: 'NULL' }],
  [undefined, { type: 'null', quoted: 'NULL' }],
  [true, { type: 'text', quoted: "'true'" }],
  [{}, { type: 'text', quoted: "'[object Object]'" }],
  [[1, 2], { type: 'text', quoted: "'1,2'" }],
  [() => 1, { type: 'text', quoted: "'() => 1'" }],
  [Uint8Array.of(0x61), { type: 'blob', quoted: "X'61'" }],
  [Uint8Array.of(0x61).buffer, { type: 'blob', quoted: "X'61'" }],
  [Uint16Array.of(0x6161), { type: 'blob', quoted: "X'6161'" }],
  [1n, { throws: 'Cannot convert a BigInt value to a number' }],
  [Symbol('s'), { throws: 'Cannot convert a Symbol value to a string' }],
];

/** What `exec` reads back for a value, or the message it throws. */
export function bound(exec: (query: string, ...values: unknown[]) => { toArray(): Record<string, unknown>[] }, value: unknown) {
  try {
    const [row] = exec('SELECT typeof(?) AS type, quote(?) AS quoted', value, value).toArray();
    return row;
  } catch (error) {
    return { throws: (error as Error).message };
  }
}
