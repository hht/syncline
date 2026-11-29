import { getTableColumns } from 'drizzle-orm';
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { defineTables } from '../../src/tables/table-definitions.ts';
import type { Device } from '../support/test-device.ts';
import { closeInstalled, failure, holds, rows, syncedPair, upload } from '../support/test-roundtrip.ts';
import { cloudStorage } from '../support/test-storage.ts';
import { char, counter, item, itemNames, pair, reading, utf8, valueTables } from '../support/test-values.ts';

// Values in SQL a device runs itself read back on the writer, the cloud, and another device as SQLite's STRICT tables convert them, legal
// under the declaration and the documented limits, or the write throws and stores nothing.

type Cloud = ReturnType<typeof cloudStorage>;

const decoder = new TextDecoder('utf-8', { fatal: true });
const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

const textOf = (hex: string) => {
  try {
    return decoder.decode(bytesOf(hex));
  } catch {
    return undefined;
  }
};
const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether a stored integer is legal for its column: 0 or 1 for a boolean, a time a Date holds for a timestamp, and otherwise an integer
 * JavaScript holds exactly.
 * @see https://tc39.es/ecma262/#sec-time-values-and-time-range
 */
function legalInteger(column: SQLiteColumn, hex: string) {
  const integer = BigInt(decoder.decode(bytesOf(hex)));
  if (column.columnType === 'SQLiteBoolean') return integer === 0n || integer === 1n;
  const mode = (column as unknown as { mode?: string }).mode;
  const range = BigInt(column.columnType !== 'SQLiteTimestamp' ? 2 ** 53 - 1 : mode === 'timestamp' ? 8.64e12 : 8.64e15);
  return integer >= -range && integer <= range;
}

/** Whether stored text is legal for its column: UTF-8, among the enum values, within the length, and JSON for a JSON column. */
function legalText(column: SQLiteColumn, hex: string) {
  const text = textOf(hex);
  if (text === undefined) return false;
  const length = 'length' in column && typeof column.length === 'number' ? column.length : Number.POSITIVE_INFINITY;
  return (
    (!column.enumValues || column.enumValues.includes(text)) &&
    text.length <= length &&
    (column.columnType !== 'SQLiteTextJson' || parses(text))
  );
}

/**
 * Whether a stored value is legal for its column under the declaration and the documented limits, starting with its storage class:
 * the declared type without its length, which a STRICT column cannot carry (text(4) stores text, its length checked as a limit).
 * @see https://sqlite.org/stricttables.html
 */
function legal(column: SQLiteColumn, type: string, hex: string, value: unknown) {
  if (type === 'null') return !column.notNull && !column.primary;
  if (type !== column.getSQLType().replace(/\(.*\)$/, '')) return false;
  if (type === 'real') return Number.isFinite(value);
  return type === 'integer' ? legalInteger(column, hex) : legalText(column, hex);
}

/** Whether every row of a table in the reference database is legal, its primary key included (at most 512 bytes encoded as JSON). */
function legalRows(reference: Cloud, table: SQLiteTable) {
  const { name } = getTableConfig(table);
  const declared = Object.values(getTableColumns(table));
  const selected = declared.flatMap(({ name: column }) => [
    `typeof("${column}") AS "${column}.type"`,
    `hex("${column}") AS "${column}.hex"`,
    `"${column}" AS "${column}"`,
  ]);
  return reference.sql
    .exec(`SELECT ${selected.join(', ')} FROM "${name}"`)
    .toArray()
    .every((stored) => {
      const key = Object.fromEntries(declared.filter(({ primary }) => primary).map(({ name: column }) => [column, stored[column]]));
      return (
        declared.every((column) =>
          legal(column, stored[`${column.name}.type`] as string, stored[`${column.name}.hex`] as string, stored[column.name]),
        ) &&
        (name !== 'item' || utf8(JSON.stringify(key)) <= 512)
      );
    });
}

/** A database with the value tables as the cloud creates them, to run SQL on as SQLite alone stores it. */
function referenceStorage() {
  const reference = cloudStorage();
  defineTables(reference, valueTables);
  return reference;
}

class Illegal extends Error {}

/** Runs SQL on the reference database, keeping its effect only if every row of the table stays legal; returns whether it was kept. */
function kept(reference: Cloud, table: SQLiteTable, statement: string) {
  try {
    reference.transactionSync(() => {
      reference.sql.exec(statement);
      if (!legalRows(reference, table)) throw new Illegal();
    });
    return true;
  } catch (error) {
    if (error instanceof Illegal || /SQLITE_CONSTRAINT/.test(String(error))) return false;
    throw error;
  }
}

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
// Text as bytes, so a NUL and any other character reach SQLite as they are.
const textLiteral = (text: string) => `CAST(x'${hexOf(new TextEncoder().encode(text))}' AS TEXT)`;
const realLiteral = (real: number) =>
  real === Number.POSITIVE_INFINITY
    ? '1e999'
    : real === Number.NEGATIVE_INFINITY
      ? '-1e999'
      : Object.is(real, -0)
        ? '-0.0'
        : `${real}`.includes('e')
          ? `${real}`
          : `${real}e0`;

/** SQL literals of every storage class, including ones a column must convert or refuse. */
const literal = fc.oneof(
  { weight: 1, arbitrary: fc.constant('NULL') },
  { weight: 3, arbitrary: fc.oneof(fc.integer(), fc.maxSafeInteger()).map(String) },
  { weight: 3, arbitrary: fc.double({ noNaN: true }).map(realLiteral) },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      '0',
      '1',
      '2',
      '1.0',
      '-0.0',
      '9007199254740992',
      '9223372036854775807',
      '-9223372036854775808',
      '8640000000000',
      '8640000000001',
      '1e999',
    ),
  },
  {
    weight: 3,
    arbitrary: fc
      .oneof(
        fc.string({ unit: char, maxLength: 8 }),
        fc.constantFrom('5', ' 5', '1e3', '1.5', '0x10', 'true', '', '{"a":1}', '[1]', 'null', '{bad', 'standard', 'custom'),
      )
      .map(textLiteral),
  },
  { weight: 1, arbitrary: fc.constantFrom("x'00ff'", "x''", "CAST(x'ff' AS TEXT)", "CAST(x'61c3' AS TEXT)") },
);

const sqlRow: fc.Arbitrary<Record<string, string>> = fc.record(
  {
    id: fc.oneof({ weight: 6, arbitrary: fc.string({ unit: char, maxLength: 12 }).map(textLiteral) }, { weight: 1, arbitrary: literal }),
    ...Object.fromEntries(itemNames.map((name) => [name, literal])),
  },
  { requiredKeys: ['id'] },
);
const sqlChange = fc.dictionary(fc.constantFrom(...itemNames), literal, { minKeys: 1, maxKeys: 4 });

/** Runs a statement on a device and on the reference database; asserts the device refused it exactly when the reference did not keep it. */
async function judgedSql(reference: Cloud, table: SQLiteTable, device: Device, statement: string) {
  const expected = kept(reference, table, statement);
  const error = await failure(() => device.write(async (execute) => execute(statement, [])));
  expect(error === undefined, `${statement}: ${error}`).toBe(expected);
  return expected;
}

test('device SQL: values read back as SQLite converts them on the writer, the cloud, and another device, or the write throws', async () => {
  await fc.assert(
    fc
      .asyncProperty(sqlRow, fc.option(sqlChange, { nil: undefined }), async (row, change) => {
        const { space, phone, tablet, online, copies } = await syncedPair();
        const reference = referenceStorage();

        const names = Object.keys(row);
        const insert = `INSERT INTO item (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
        if (!(await judgedSql(reference, item, phone.device, insert))) {
          expect(phone.device.private.pending()).toEqual([]);
          return holds([phone.storage], item, []);
        }
        await upload(space, phone.device, online);
        expect(space.held()).toEqual([]);
        holds(copies, item, rows(reference, item));

        if (change) {
          const set = Object.entries(change).map(([name, value]) => `"${name}" = ${value}`);
          if (await judgedSql(reference, item, tablet.device, `UPDATE item SET ${set.join(', ')}`))
            await upload(space, tablet.device, online);
          expect(space.held()).toEqual([]);
          holds(copies, item, rows(reference, item));
        }
        await phone.device.write(async (execute) => execute('DELETE FROM item', []));
        await upload(space, phone.device, online);
        holds(copies, item, []);
      })
      .afterEach(closeInstalled),
    // Text in a column declared with a length, whose SQL type is text(4) while its STRICT column stores text.
    { numRuns: 40, examples: [[{ id: textLiteral('a'), code: textLiteral('ab') }, undefined]] },
  );
});

test('device SQL on key columns: keys SQLite converts insert and delete the same row everywhere, or the write throws', async () => {
  const keyed = [
    { table: counter, keys: ['id'] },
    { table: reading, keys: ['at'] },
    { table: pair, keys: ['name', 'n'] },
  ] as const;
  await fc.assert(
    fc
      .asyncProperty(
        fc.constantFrom(...keyed),
        fc.array(literal, { minLength: 2, maxLength: 2 }),
        fc.array(literal, { minLength: 2, maxLength: 2 }),
        async ({ table, keys }, inserted, deleted) => {
          const { space, phone, tablet, online, copies } = await syncedPair();
          const reference = referenceStorage();
          const { name } = getTableConfig(table);

          const insert = `INSERT INTO "${name}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map((_, index) => inserted[index]).join(', ')})`;
          if (!(await judgedSql(reference, table, phone.device, insert))) return holds([phone.storage], table, []);
          await upload(space, phone.device, online);
          holds(copies, table, rows(reference, table));

          const where = keys.map((key, index) => `"${key}" = ${deleted[index]}`).join(' AND ');
          if (await judgedSql(reference, table, tablet.device, `DELETE FROM "${name}" WHERE ${where}`))
            await upload(space, tablet.device, online);
          expect(space.held()).toEqual([]);
          holds(copies, table, rows(reference, table));
        },
      )
      .afterEach(closeInstalled),
    { numRuns: 40 },
  );
});
