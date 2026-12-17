import fc from 'fast-check';
import { expect, test } from 'vitest';
import { rowSize, under } from '../../src/cloud/batches.ts';
import { scanOf } from '../../src/sqlite/storage.ts';
import { cloudStorage } from '../support/test-storage.ts';

// How many rows a read takes by their byte sizes: each row whose preceding rows total less than the budget, and always the first; and
// how many rows it counts as read: those taken, and the one SQLite steps past them once the budget stops the read.

test('a scan with under(budget) takes the first row, and each further row while the rows before it total less than the budget, counting one row past them once the budget stops it', () => {
  const storage = cloudStorage('CREATE TABLE sized (at INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
  const exec = storage.sql.exec;
  let last: ReturnType<typeof exec> | undefined;
  storage.sql.exec = (sql, ...bindings) => {
    last = exec(sql, ...bindings);
    return last;
  };
  const scan = scanOf(storage);
  fc.assert(
    fc.property(fc.array(fc.nat(4), { maxLength: 6 }), fc.integer({ min: 1, max: 12 }), (sizes, budget) => {
      storage.sql.exec('DELETE FROM sized');
      for (const [at, bytes] of sizes.entries()) storage.sql.exec('INSERT INTO sized VALUES (?, ?)', at, bytes);
      const total = (count: number) => sizes.slice(0, count).reduce((sum, size) => sum + size, 0);
      let taken = 0;
      while (taken < sizes.length && (taken === 0 || total(taken) < budget)) taken += 1;
      const stopped = taken > 0 && total(taken) >= budget;
      const { rows, read } = scan('SELECT bytes, at FROM sized ORDER BY at', [], under(budget));
      expect(rows).toEqual(sizes.slice(0, taken).map((bytes, at) => [bytes, at]));
      expect(read).toBe(stopped ? taken + 1 : taken);
      // The test double counts the rows SQLite stepped, as Durable Object SQL does: the count is exact unless no row was left to step to.
      expect(last?.rowsRead).toBe(Math.min(read, sizes.length));
    }),
  );
});

test('rowSize counts the bytes octet_length gives text, blobs, and integers, and nothing for null', () => {
  const storage = cloudStorage('CREATE TABLE v (k INTEGER PRIMARY KEY, t TEXT, b BLOB, i INTEGER)');
  fc.assert(
    fc.property(
      fc.option(fc.string({ unit: 'grapheme' }), { nil: null }),
      fc.option(fc.uint8Array({ maxLength: 8 }), { nil: null }),
      fc.option(fc.maxSafeInteger(), { nil: null }),
      (text, blob, integer) => {
        storage.sql.exec('DELETE FROM v');
        storage.sql.exec('INSERT INTO v VALUES (1, ?, ?, ?)', text, blob, integer);
        const [row] = storage.sql.exec('SELECT t, b, i FROM v').raw().toArray();
        const [sized] = storage.sql
          .exec('SELECT ifnull(octet_length(t), 0) + ifnull(octet_length(b), 0) + ifnull(octet_length(i), 0) AS n FROM v')
          .toArray();
        expect(rowSize(row as unknown[])).toBe(Number(sized?.n));
      },
    ),
  );
});
