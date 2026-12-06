import { atomicOf, readOnlyOf, retiredOf, tableList, tablesOf } from '../tables/declaration.ts';
import { deviceDefinitions } from '../tables/device-definitions.ts';
import { tableName } from '../tables/table-definitions.ts';
import type { OpenOptions, Schema } from './syncline.ts';

/**
 * What the core's open call receives from the options of openSyncline: tables encoded as metadata, the owner, and checksum settings,
 * and what it receives from their token function; refuses options that would reach the core or the database file wrong (JSON writes
 * NaN and infinities as null, other types fail to decode with no option named, and a name holding a path separator reaches another
 * directory).
 * What this module must not know: how the call reaches the core or what the core does with it.
 */

/** Longest timer the web runs (the shell caps longer ones to it), so the delay means the same on every platform. */
const maxDelay = 2 ** 31 - 1;

/** Throws naming the option unless ok, showing the value given. */
function check(ok: boolean, option: string, rule: string, value: unknown) {
  if (!ok) throw new TypeError(`${option} must be ${rule}, got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
}

/** Text that JSON carries to the core as given: SQLite and the native strings replace a lone surrogate. */
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.isWellFormed();
const isOptional = (value: unknown, is: (value: unknown) => boolean) => value === undefined || is(value);
const isBoolean = (value: unknown) => typeof value === 'boolean';
const isCount = (value: unknown, max: number) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

/**
 * What answers the core's token request: the text token() resolved to, or an error at once for anything else, which the core could
 * not decode and would wait out until the token request times out. Names the value by its type, which reading never throws, unlike
 * converting it or reading its Symbol.toStringTag, which a getter may throw from.
 */
export function tokenAnswer(value: unknown) {
  if (typeof value === 'string' && value.isWellFormed()) return { token: value };
  return { error: `token() must resolve to text without a lone surrogate, got ${value === null ? 'null' : typeof value}` };
}

/** Returns the tables of openShared's arguments, throwing naming any argument that is not as documented. */
export function sharing(name: unknown, options: { schema: unknown; url: unknown; token?: unknown; userID?: unknown }) {
  // The private space is the channel named '', so a shared space under that name would replace its status
  check(isText(name), 'Shared space name', 'non-empty well-formed text', name);
  check(isText(options.url), 'url', 'a non-empty well-formed string', options.url);
  check(
    isOptional(options.token, (value) => typeof value === 'function'),
    'token',
    'a function',
    options.token,
  );
  check(isOptional(options.userID, isText), 'userID', 'a non-empty well-formed string', options.userID);
  return tablesOf(options.schema, 'schema');
}

/** Serializes opening options for the core: encodes tables as metadata; leaves daily checksum rows to core defaults unless specified. */
export function opening<S extends Schema>(options: OpenOptions<S>) {
  const { name, url, token, allowCleartext, userID, discardPending, checksumRowsPerDay, uploadDelay } = options;
  // Every platform stores the database as the name with .db added, in the app's own directory.
  check(isText(name) && !/[/\\\0]/.test(name), 'name', 'non-empty well-formed text without /, \\, or NUL', name);
  // Without an owner the core records and clears nothing, so the next user to sign in would read this one's rows
  check(isText(userID), 'userID', 'a non-empty well-formed string', userID);
  check(isText(url), 'url', 'a non-empty well-formed string', url);
  check(typeof token === 'function', 'token', 'a function', token);
  check(isOptional(allowCleartext, isBoolean), 'allowCleartext', 'a boolean', allowCleartext);
  check(isOptional(discardPending, isBoolean), 'discardPending', 'a boolean', discardPending);
  check(
    isOptional(uploadDelay, (value) => isCount(value, maxDelay)),
    'uploadDelay',
    `a positive integer of milliseconds at most ${maxDelay}`,
    uploadDelay,
  );
  check(
    isOptional(checksumRowsPerDay, (value) => isCount(value, Number.POSITIVE_INFINITY)),
    'checksumRowsPerDay',
    'a positive integer',
    checksumRowsPerDay,
  );
  const tables = tablesOf(options.schema, 'schema');
  const localTables = tablesOf(options.localOnly === undefined ? {} : options.localOnly, 'localOnly');
  const readOnly = tableList(options.readOnly === undefined ? [] : options.readOnly, 'readOnly');
  const retired = retiredOf(options.retired === undefined ? [] : options.retired);
  const readOnlyNames = readOnlyOf(tables, readOnly);
  return {
    config: {
      synced: deviceDefinitions(tables),
      localOnly: deviceDefinitions(localTables, { localOnly: true }),
      readOnly: [...readOnlyNames],
      retired,
      schemas: [...tables, ...localTables].filter((table) => options.validation?.has(table)).map(tableName),
      atomic: atomicOf(tables, readOnlyNames, options.atomic === undefined ? [] : options.atomic),
    },
    owner: userID,
    ...(discardPending && { discardPending }),
    checksum: checksumRowsPerDay === undefined ? {} : { rowsPerDay: checksumRowsPerDay },
  };
}
