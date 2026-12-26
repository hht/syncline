# Exports

English | [简体中文](zh-CN/exports.md)

An exporter copies a private space's rows somewhere else: a database for cross-user queries, analytics, search. Only private spaces (`SynclineSpace`) have exporters.

`d1Exporter` writes to D1. For another destination, [write your own](#writing-your-own-exporter).

## Export to D1

Create a D1 table per exported table, plus the position table:

```sql
CREATE TABLE exported_note (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id));
CREATE TABLE syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID;
```

- `space` holds the space's name.
- Every synced column of the table keeps its name. A synced column cannot be named `space`: it fails the export.
- The primary key must be `space` followed by the synced primary key, with no other unique index and no `COLLATE` on its columns. Under `NOCASE`, keys `a` and `A` would share one D1 row, which a write of either overwrites and a delete of either removes.
- Leave the other columns nullable: a column leaving sync is set to null, and SQLite cannot drop `NOT NULL` from a column.
- Declare no foreign keys between exported tables. D1 enforces them, and an export writes tables in name order, so a row may arrive before the row it references.
- Create a table `WITHOUT ROWID` when its rows stay under about 1,000 bytes: it keeps each row once, by its primary key, so adding a row bills 1 row written rather than 2.
- Keep a table of larger rows a plain table, as `exported_note` is, since a note can be longer. In a `WITHOUT ROWID` table such a row spills into a page of its own: rows of 2,000 characters took 2.2 times the storage and twice as long to read ([WITHOUT ROWID](https://sqlite.org/withoutrowid.html)).

Create it in the space's constructor, naming each table's destination:

```ts
    const d1 = d1Exporter(env.EXPORTS, ctx.id, { tables: { note: 'exported_note' } });
```

Then pass it in `exporters`, beside the example's exporter of [requests from devices](requests.md):

```ts
        exporters: { d1, requests: { position: async () => this.#requestsAt(), write: (chunk) => this.#sendRequests(chunk) } },
```

- Each chunk is one D1 [batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), which D1 runs as one transaction.
- A chunk bills 2 rows written for its position, one to claim the space and one to save the position. Each row it adds bills 1 more in a `WITHOUT ROWID` table and 2 in a plain one; each row it updates or deletes bills 1.
- Tables missing from `tables` are not exported. A table removed from it, or moved to another D1 table, keeps its rows in the D1 table it left.
- Add a column to the D1 table before adding it to the synced table. Until then, exports fail with `export.failed` and retry, writing nothing.
- A column that leaves sync is set to null in D1. A table that leaves sync loses this space's rows.
- Keep a D1 table and its columns until every space has exported past the change that took them out of sync. Clearing a column D1 no longer has fails the export until you add it back.
- Changing `tables` exports each space from scratch at its next write. To export each space when its object next starts instead, also rename the exporter in `exporters`.
- Export a space into a D1 database with one `d1Exporter`. A second one, of other tables or from another Durable Object class reusing the space's name, is not supported: they take the position over in turn and export from scratch each time, failing with `export.failed` only when they run at once.
- Keep the rows of `syncline_export_position`, even after `eraseSpace`. Each holds only the space's name, its epoch, and its position, and fences off late chunks of the space's earlier exports.
- A table exports at most 98 columns. D1 binds at most 100 parameters to a statement.
- Reach the space with `getByName`. Cloudflare gives an object its name only when it is reached by a name of at most 1,024 bytes ([`name`](https://developers.cloudflare.com/durable-objects/api/id/#name)). Without one, the export throws and retries instead of writing under another key.

## Timing

- The first export runs about 60 seconds after a write (`exportDelay`). When checking by hand, wait at least that long before querying the destination.
- Every write to a synced table of the space sets off every exporter, whichever tables it exports, and `d1Exporter` writes at least two rows to D1 on each run even when none of its tables changed. A longer `exportDelay` puts more writes in one run, so it costs less and the destination lags more.
- A failed export retries with backoff, up to 1 hour apart.
- One alarm starts exports for at most 10 minutes (`exportBudget`), then continues in the next. A write still running then finishes first, if it ends within 14 minutes of the alarm's start.
- An exporter added by a deploy gets the space's full snapshot the next time that space's object starts, or on its next write.

In tests, set `exportDelay` to 0. See [Testing](testing.md).

## After a rebuild or restore

A rebuilt space, or one restored with `restoreSpace` to a time before your destination's last export, no longer recognizes the position your destination kept. Its next export is a full snapshot:

- `reset` is `true`.
- `patch` starts with `clear`.

Delete every row you exported for this space, then write the snapshot. `d1Exporter` does this itself.

After `restoreSpace`, this happens on the space's next write.

After `eraseSpace`, your destination keeps the space's rows until the space is written again. Delete them yourself. For D1, raise the space's epoch in the same batch, so a chunk the space's last export still has on its way writes nothing:

```ts
  await eraseSpace(env.USER_SPACE, space);
  // One batch, one transaction: raising the epoch fences off a chunk the space's last export may still have on its way to D1.
  await env.EXPORTS.batch([
    env.EXPORTS.prepare('UPDATE syncline_export_position SET epoch = epoch + 1 WHERE space = ?').bind(space),
    env.EXPORTS.prepare('DELETE FROM exported_note WHERE space = ?').bind(space),
  ]);
```

## Writing your own exporter

An exporter has two methods:

- `position()` returns the position your destination stored last, or `undefined` before the first export. Any other value, `null` included, restarts the export from scratch and is reported as an error: the first chunk then comes with `reset`, and with that value as `from`.
- `write({ from, next, reset, patch })` writes one chunk of changes and stores `next` as the new position.

Store the rows and `next` together, and only while the stored position still equals `from`. A retried or overlapping call then changes nothing. Alternatively, as `d1Exporter` does, claim the destination in `position()` and write only while that claim is the latest. Throw on failure; Syncline delivers the chunk from the same position again.

`patch` holds these operations:

| `op` | Meaning |
|---|---|
| `put` | The whole current row, every synced column, as stored: keyed by column name, with booleans as 0 or 1, timestamps as numbers, and JSON as text |
| `del` | The row with this key is gone |
| `clear` | Drop all rows exported for this space; a full snapshot follows |
| `drop` | Without `columns`: drop this space's rows of the table; the table left sync, or its rows follow again. With `columns`: those columns left sync |

[`d1Exporter`](../../src/features/d1.ts) is a complete example: every statement of a chunk runs only while the claim its `position()` made is the latest, which also stops a late chunk of a run that timed out, and the last one saves `next`.
