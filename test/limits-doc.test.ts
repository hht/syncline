import { readFileSync } from 'node:fs';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { defaultShards, maxShards, reconnectRate } from '../src/cloud/broadcast.ts';
import { Buckets, bucketBytes } from '../src/cloud/buckets.ts';
import { commitFloor, nameBytes, notifyTimeout, readRows, sharedWriteRows, streamAnswers } from '../src/cloud/limits.ts';
import { defaultConnections } from '../src/cloud/server.ts';
import { defaultRows } from '../src/cloud/shared.ts';
import { Space } from '../src/cloud/space.ts';
import { receiveTimeout as shellReceiveTimeout } from '../src/expo/shell.ts';
import { defaultExportBudget, defaultExportDelay, maxExportDelay } from '../src/features/exports.ts';
import {
  keyBytes,
  maxTextLength,
  subscriptionBytes,
  tableNameChars,
  writeBytes,
  writeKeyBytes,
  writeRows,
} from '../src/protocol/limits.ts';
import {
  expired,
  invalidPush,
  overQuota,
  pullNeeded,
  pushFailed,
  pushMutations,
  socketLimit,
  tooManyConnections,
  unsupportedMessage,
} from '../src/protocol/messages.ts';
import { versionMismatch } from '../src/protocol/version.ts';
import { statementBytes, valueBytes, valueChars } from '../src/sqlite/storage.ts';
import { schemaMismatch } from '../src/tables/declaration.ts';
import { rustLimits } from './support/test-rust.ts';
import { cloudStorage } from './support/test-storage.ts';

// Documentation limits for integrators match code constants: each statement is computed dynamically from constants; modifying constants without updating documentation fails. Device-side values are read from the Rust core.
// Every number Limits and Edge cases write in digits stands in such a statement, or in one listed as given by no constant of this repository;
// every number of the connection codes table of Errors stands in such a statement.

const {
  receiveTimeout,
  pingAfter,
  pongWithin,
  slowestRate,
  baseDelay,
  maxDelay,
  maxRowBytes,
  rowsPerDay,
  interval,
  renewBefore,
  renewSpread,
  safeInteger,
} = rustLimits();

const reference = (path: string) => readFileSync(new URL(`../docs/reference/${path}`, import.meta.url), 'utf8');
// Limits states the rules; Edge cases holds the rare situations, with numbers of their own.
const limits = `${reference('limits.md')}\n${reference('edge-cases.md')}`;
const peers: Record<string, string> = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).peerDependencies;
/** A number as the document writes it, with its separators. */
const numbers = /\d+(?:[.,:/-]\d+)*/g;

const count = (value: number) => value.toLocaleString('en-US');
const seconds = (ms: number) => `${ms / 1000} ${ms === 1000 ? 'second' : 'seconds'}`;
const minutes = (ms: number) => `${ms / 60_000} ${ms === 60_000 ? 'minute' : 'minutes'}`;
const hours = (ms: number) => `${ms / 3_600_000} ${ms === 3_600_000 ? 'hour' : 'hours'}`;
const mib = (bytes: number) => `${bytes / 2 ** 20} MiB`;
const mb = (bytes: number) => `${bytes / 1_000_000} MB`;
const kb = (bytes: number) => `${bytes / 1000} KB`;
const thousands = (value: number) => count(Math.floor(value / 1000) * 1000);

const note = sqliteTable('note', { id: text().primaryKey() });

/** The most rules without a filter or bucket columns a table of two columns takes. */
function mostRules() {
  const pair = sqliteTable('pair', { id: text().primaryKey(), status: text() });
  const accepts = (count: number) => {
    try {
      new Buckets([pair], Object.fromEntries(Array.from({ length: count }, (_, n) => [`r${n}`, { pair: {} }])));
      return true;
    } catch {
      return false;
    }
  };
  let most = 0;
  for (let step = 4096; step >= 1; step /= 2) if (accepts(most + step)) most += step;
  return most;
}

/**
 * Row writes billed for uploading `writes` writes changing `rows` rows each of a table without indexes, as the daily cap counts them:
 * together in one upload, or one upload each (apart); same has every write change the same rows.
 */
function billed(writes: number, rows: number, { apart = false, same = false } = {}) {
  const space = new Space(cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), [note]);
  const changes = (write: number) =>
    Array.from({ length: rows }, (_, row) => ({ op: 'put' as const, table: 'note', row: { id: `${same ? 0 : write}-${row}` } }));
  const mutations = Array.from({ length: writes }, (_, write) => ({ client: 'c1', id: write + 1, changes: changes(write) }));
  for (const batch of apart ? mutations.map((mutation) => [mutation]) : [mutations]) space.push(batch);
  return space.pushedToday();
}

/** Each index of a rule is one more row written per insert. */
const ruleIndexes = new Buckets([note], { rule: { note: { where: "id = 'a'" } } }).indexes('note').length;
// One bucket of a rule named `team` with a UUID parameter, as the subscription's JSON holds it, with its comma.
const bucketEntry = JSON.stringify(JSON.stringify(['team', crypto.randomUUID()])).length + 1;
// The cloud binds the pending clients of a pull, each with its earliest pending write, as one SQL value: "<client UUID>":1 and a comma each.
const clientEntry = JSON.stringify({ [crypto.randomUUID()]: 1 }).length - 1;

/**
 * Statements of the document tied to the code: computed from it, or for the last four held by other tests. Each claims its numbers
 * once: one the document makes twice is listed twice.
 */
const stated = [
  // Schema and writes
  `Table names hold at most ${count(tableNameChars)} characters.`,
  `takes at most ${count(keyBytes)} bytes encoded as JSON (UTF-8)`,
  `total at most ${count(maxRowBytes)} bytes.`,
  `a server write past Cloudflare's ${mb(valueBytes)} row limit fails`,
  `One local write holds at most ${mib(writeBytes)} (UTF-8).`,
  `One write changes at most ${count(writeRows)} rows.`,
  `total at most ${mb(writeKeyBytes)} encoded as JSON.`,
  `Shared spaces accept only server writes, up to ${count(sharedWriteRows)} rows each.`,
  `the cloud closes the connection with ${overQuota}.`,
  `A private space accepts ${count(defaultConnections)} concurrent connections (\`connections\`).`,
  `that device waits a random time up to ${seconds(maxDelay)} before reconnecting.`,
  // Backoff after an upload refused for the day waits a random time up to its longest delay
  `reconnects about every ${seconds(maxDelay / 2)} until the next UTC day`,
  // Downloads, storage, and shared spaces
  `closes its connection (${pullNeeded})`,
  `requests at most ${count(rowsPerDay)} rows per day (\`checksumRowsPerDay\`)`,
  `the greater of roughly ${mib(commitFloor)} and 1/4 of the data`,
  `takes at most ${count(subscriptionBytes)} bytes encoded as JSON`,
  `at most ${count(bucketBytes)} bytes per bucket`,
  `That is about ${Math.round(subscriptionBytes / bucketEntry / 10) * 10} buckets when rules have one UUID parameter.`,
  `(\`#${defaultShards - 1}\` with the default ${count(defaultShards)} shards), fits in ${count(nameBytes)} bytes (UTF-8)`,
  `spread over ${count(defaultShards)} broadcast shards by default (\`shards\`), and at most ${count(maxShards)} shards.`,
  `and one download request fetches up to ${count(streamAnswers)} chunks.`,
  // A round queued behind the one in flight waits for both to time out
  `each write waits up to ${seconds(notifyTimeout)} for it, and a write arriving meanwhile up to ${seconds(2 * notifyTimeout)}.`,
  // Cloudflare allows 10,000 subrequests per invocation by default, and a publish calls every shard.
  // @see https://developers.cloudflare.com/workers/platform/limits/#subrequests
  `One request can await about ${count(Math.floor(10_000 / defaultShards))} publishes`,
  `Each rule with a filter or bucket columns adds ${ruleIndexes} billed row write per insert`,
  `fits in one ${kb(statementBytes)} statement: about ${count(Math.floor(mostRules() / 100) * 100)} rules without a filter or bucket columns`,
  `recorded every ${count(defaultRows)} modified rows by default (\`chunkRows\`)`,
  `in steps of up to ${count(readRows)} rows`,
  // Timing
  `when a message fits in ${count(socketLimit)} bytes (UTF-8)`,
  `If no data is received for ${seconds(receiveTimeout)}`,
  `idle for ${seconds(pingAfter)}, and if no message arrives within ${seconds(pongWithin)}`,
  `as long as its bytes take at ${kb(slowestRate)}/s`,
  `min(${seconds(maxDelay)}, ${seconds(baseDelay)} * 2ⁿ)`,
  `${count(reconnectRate)} devices per second`,
  `${seconds(defaultExportDelay)} after a write (\`exportDelay\`)`,
  `back off up to ${hours(maxExportDelay)} on failure`,
  `exports for at most ${minutes(defaultExportBudget)} per alarm (\`exportBudget\`)`,
  // Things to know
  `An uploaded write is billed ${billed(1, 1) - 1} row writes besides the rows it changes`,
  `One \`write\` of 100 rows costs ${billed(1, 100)}.`,
  `100 writes of one row each cost ${billed(100, 1)}, and 100 writes to the same row cost ${billed(100, 1, { same: true })}.`,
  `Uploaded one at a time, 100 writes of one row each cost ${billed(100, 1, { apart: true })}.`,
  // Requirements
  `\`expo\` ${peers.expo}.`,
  `\`react\` ${peers.react} and \`@tanstack/react-query\` ${peers['@tanstack/react-query']}.`,
  `\`expo-background-task\` ${peers['expo-background-task']} and \`expo-task-manager\` ${peers['expo-task-manager']}.`,
  `\`drizzle-orm\` ${peers['drizzle-orm']}.`,
  // Edge cases
  `on about ${thousands(valueBytes / clientEntry)} launches without ever syncing`,
  `up to about ${(writeBytes / slowestRate / 3600).toFixed(1)} hours for one ${mib(writeBytes)} write`,
  `in a bucket over ${count(bucketBytes)} bytes`,
  `Integer columns hold values within ±${count(safeInteger)}`,
  `holds at most that many UTF-16 code units. The length must be a whole number from 1 to ${count(maxTextLength)}, or the table throws`,
  `between ${renewBefore / 60_000} and ${minutes(renewBefore + renewSpread)} before its token expires`,
  `only when the token had more than ${minutes(renewBefore + renewSpread)} left`,
  `closes the connection with code ${expired}, which shows in \`downloadError\``,
  `return tokens with more than ${minutes(renewBefore + renewSpread)} left`,
  // The schedule's reset limit, a shared space's hourly wake and retry delay, and how long its later download pieces stay cached sit in
  // modules typed for the Workers runtime, out of this test's reach: the tests of those modules hold the four numbers.
  'pauses for a day after 3 tries in a row',
  'For up to 1 day, its remaining pieces can come from cache',
  'online devices hear about it within 1 hour',
  'at its hourly wake-up, up to 1 hour later',
  'get the change about 1 second later',
];

/** Statements whose numbers no constant of this repository gives: Cloudflare's limits, measurements, and names. */
const outside = [
  'Text must be valid UTF-16.',
  '`-0` is stored as `0`.',
  'inserting 10,000 rows into one bucket of a shared space took about 2 seconds of CPU. Moving each of them to another bucket took about 5 seconds.',
  'needs about 1.1 times the final database size in free disk space, plus about 64 MiB.',
  'needs about 2 times, plus about 64 MiB.',
  'folds it into the file each time it passes about 64 MiB.',
  'One space holds at most 10 GB.',
  'Plan for about 1,000 devices online at once per shard',
  'a change reaching all 1,000 devices on one shard added about 70 ms',
  'any point in the last 30 days',
  'is refused with 401 at its next request',
  // Cloudflare's hibernation delay.
  'as after about 10 seconds without requests it may',
  // A measurement on Cloudflare, and Cloudflare's CPU limit.
  "a bucket rule's index on 800,000 short rows took about 0.7 seconds of CPU, growing slightly faster than the rows: the default 30 seconds runs out before 30,000,000 such rows",
  'raise `limits.cpu_ms` in wrangler, up to 5 minutes.',
  'tried 3 times, then once a day',
  'a compatibility date of 2026-04-07 or later',
  'object storage such as R2',
  'a virtual table such as an FTS5 index',
  "an FTS5 index's internal tables",
  "For an external content FTS5 index, run its `'rebuild'` command.",
  'such as `text({ length: 40 })`',
  'a boolean, null, or a `Uint8Array`',
  // Measured on Durable Objects, comparing tables with and without rowids.
  'A row of about 1,000 to 1,500 bytes, primary key included, spills into a 4 KB page of its own and takes about 2 to 4.3 times the storage of a plain table (3.3 times for rows of 1,000 characters, measured on Cloudflare), so the space reaches 10 GB sooner. Other rows take at most about 12% more',
  'so adding a row bills 1 row written.',
  'A site keeps at most 5 databases',
  "While an app's backup data is over 25 MB",
  // What the largest download chunk comes to.
  'keeps receiving its chunk, up to about 15 MB, then drops it.',
];

test.each(stated)('limits.md or edge-cases.md states: %s', (sentence) => {
  expect(limits).toContain(sentence);
});

/** The connection codes table of Errors. */
const codes = [
  `Except for ${pullNeeded}, ${versionMismatch}, and ${schemaMismatch}, the code shows`,
  `| ${pullNeeded} | The device must download first |`,
  `| ${expired} | Token expired |`,
  `| ${versionMismatch} | App and cloud versions differ |`,
  `| ${schemaMismatch} | App and cloud schemas differ |`,
  `| ${invalidPush} | Cloud rejected a batch of uploaded writes (unreadable, or past a limit) | Stops uploading; see [\`uploadError\` shows code ${invalidPush}](#uploaderror-shows-code-${invalidPush}) |`,
  `| ${tooManyConnections} | Too many connections | Retries within ${seconds(maxDelay)} |`,
  `| ${pushFailed} | Cloud failed to store the upload |`,
  `| ${overQuota} | Upload quota reached |`,
  `| ${unsupportedMessage} | Binary message, or an upload to a shared space |`,
];

test.each(codes)('errors.md states: %s', (sentence) => {
  expect(reference('errors.md')).toContain(sentence);
});

/** Numbers `text` writes in digits outside `sentences`, each of which it must hold. */
function unclaimed(text: string, sentences: string[]) {
  let rest = text;
  for (const sentence of sentences) {
    expect(rest).toContain(sentence);
    rest = rest.replace(sentence, () => '');
  }
  return rest.match(numbers) ?? [];
}

test('every number the connection codes table of errors.md writes in digits stands in a statement tied to the code', () => {
  const errors = reference('errors.md');
  const start = errors.indexOf('### Connection errors');
  expect(unclaimed(errors.slice(start, errors.indexOf('\n### ', start)), codes)).toEqual([]);
});

test('every number limits.md and edge-cases.md write in digits stands in a statement tied to the code, or in one listed as given by no constant', () => {
  expect(unclaimed(limits, [...stated, ...outside])).toEqual([]);
});

test('checksum verification waits a full day after completing a round', () => {
  expect(interval).toBe(24 * 3_600_000);
  expect(limits).toContain('a full day after the previous round completed');
});

test.each(['limits.md', 'edge-cases.md', 'errors.md', 'api.md'])(
  'the Chinese translation of %s states the same numbers as the English',
  (path) => {
    const sorted = (text: string) => (text.match(numbers) ?? []).sort();
    expect(sorted(reference(`zh-CN/${path}`))).toEqual(sorted(reference(path)));
  },
);

test('the API reference states how many chunks one pull request carries as the cloud sends them', () => {
  for (const phrase of [
    `then carries up to ${count(streamAnswers)} chunks`,
    `one pull request downloads up to ${count(streamAnswers)} chunks`,
  ])
    expect(reference('api.md')).toContain(phrase);
});

test('Rust device-side limits match cloud limits', () => {
  expect(rustLimits()).toMatchObject({
    valueBytes,
    valueChars,
    keyBytes,
    writeRows,
    writeKeyBytes,
    writeBytes,
    pushMutations,
    socketLimit,
  });
});

test('web shell determines HTTP pull stall from core duration (native shell imports core constants directly)', () => {
  expect(shellReceiveTimeout).toBe(receiveTimeout);
});
