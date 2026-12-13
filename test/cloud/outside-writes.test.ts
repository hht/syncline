import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { unchunked } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Syncline sends devices the rows its own writes change, under the keys they give, as the rows then are: a cloud trigger's other writes
// are not sent, and a key the trigger changes leaves devices without the row.

const item = sqliteTable('item', { id: text().primaryKey(), code: text() });
const other = sqliteTable('other', { id: text().primaryKey() });

test.for([
  ['changes the key', "UPDATE item SET id = 'b' WHERE id = NEW.id", [{ op: 'del', table: 'item', key: { id: 'a' } }]],
  ['writes another row', "INSERT INTO other VALUES ('o')", [{ op: 'put', table: 'item', key: { id: 'a' }, row: { id: 'a', code: 'x' } }]],
  [
    'updates the written row',
    "UPDATE item SET code = 't' WHERE id = NEW.id",
    [{ op: 'put', table: 'item', key: { id: 'a' }, row: { id: 'a', code: 't' } }],
  ],
] as const)('a server write whose cloud trigger %s sends devices only the written row, as it then is', ([, body, patch]) => {
  const storage = cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY, code TEXT)', 'CREATE TABLE other (id TEXT PRIMARY KEY)');
  storage.sql.exec(`CREATE TRIGGER t AFTER INSERT ON item BEGIN ${body}; END`);
  const space = new Space(storage, [item, other]);
  const base = space.head();
  expect(space.mutate((tx) => tx.insert(item, { id: 'a', code: 'x' })).patch).toEqual(patch);
  // A pull reads the same log: devices catching up later receive the same rows.
  expect(space.pull({ cookie: base }, unchunked)).toMatchObject({ patch });
});

// A row deleted outside Syncline is gone, so deleting it through Syncline changes nothing and sends nothing.
test('a row deleted outside Syncline is not sent, even by a server delete of it afterwards', () => {
  const storage = cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY, code TEXT)', 'CREATE TABLE other (id TEXT PRIMARY KEY)');
  const space = new Space(storage, [item, other]);
  space.mutate((tx) => tx.insert(item, { id: 'a', code: 'x' }));
  const base = space.head();
  storage.sql.exec("DELETE FROM item WHERE id = 'a'");
  space.mutate((tx) => tx.delete(item, { id: 'a' }));
  expect(space.pull({ cookie: base }, unchunked)).toMatchObject({ patch: [] });
});

// A server write records the key it gives, so it gives every key column: a default Drizzle or SQLite would fill in is not taken.
test('a server write leaving out a primary key column that has a default throws and writes nothing', () => {
  const defaulted = sqliteTable('item', {
    id: text()
      .primaryKey()
      .$defaultFn(() => 'made'),
    code: text(),
  });
  const storage = cloudStorage("CREATE TABLE item (id TEXT PRIMARY KEY DEFAULT 'd', code TEXT)");
  const space = new Space(storage, [defaulted]);
  const base = space.head();
  expect(() => space.mutate((tx) => tx.insert(defaulted, { code: 'x' }))).toThrow('Write on table item is missing primary key id');
  expect(space.head()).toEqual(base);
  expect(storage.sql.exec('SELECT * FROM item').toArray()).toEqual([]);
});
