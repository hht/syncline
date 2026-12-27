# Limits

English | [简体中文](zh-CN/limits.md)

Read [Schema](#schema) and [Writes](#writes) before you design your tables. Each limit says what happens when you go past it. Rare situations are in [Edge cases](edge-cases.md).

## Schema

### Column types

- Columns can store integers, reals, and text.
- BLOB, bigint, and numeric columns are not supported.
- A custom type declares a type only, such as `text`, in cloud tables too. Syncline creates each column with its type alone, so a type that also declares a `COLLATE`, `CHECK`, `DEFAULT`, or another constraint is not supported. To compare ignoring case, write `COLLATE NOCASE` in your queries.
- A column cannot change its storage type later.
- A non-null column added to an existing table needs a constant default.
- These rules apply to local-only tables too.

An unsupported type throws when the app opens the database. A changed storage type or a non-null column without a constant default fails opening: `sync()` rejects and `downloadError` is set. For the private space, `waitForReady()` rejects too. In the cloud, breaking any of these rules makes `SynclineSpace` and `SynclineSharedSpace` throw.

### Table and column names

- Use only ASCII letters, digits, and underscores.
- Don't start a name with a digit.
- Table names hold at most 64 characters.
- Table and column names ignore case: `Note` and `note` are the same table, or the same column. Keep the spelling a table or column was first created with.
- Don't start a table name with `_syncline_` or name a column `_extra`, in any case. Syncline reserves both.
- A few more names are refused: see [Names every JavaScript object has](edge-cases.md#names-every-javascript-object-has-cannot-be-used).

Breaking a rule throws when the app opens the database, except a table or column name spelled differently from the stored one, which fails opening the same way as a changed storage type. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw.

### Keys

- Every table needs a primary key, local-only tables included.
- Give every row of a synced table a primary key no other device will produce, such as a UUID. SQLite fills in a missing integer key only in local-only tables, and `autoIncrement` is allowed only there.
- A key column of a synced table, or of a cloud table replacing one, cannot take `$onUpdate`, which would change the key on each update. A custom type's `toDriver` must give the same value each time for the same input; otherwise devices may never receive a row a server write gives.
- A foreign key can point only at the primary key of a synced table in the same space.
- Deleting a row of a synced table deletes the rows of synced tables referencing it. So does changing its primary key, which deletes the row and inserts another; rows the same `write` points at the new key stay. A foreign key of a synced table declaring an `onDelete` or `onUpdate` other than `'cascade'` throws when the app opens the database, and in the cloud the object throws when it starts. A foreign key of a local-only or cloud-only table does nothing: deleting the row it references leaves its rows. Neither does one a cloud table replacing a synced table declares, whatever its action: the synced table's foreign keys cascade.
- SQLite enforces foreign keys in Durable Objects, those of tables you created yourself with `REFERENCES`. In a synced table you created, leave them out: Syncline cascades the foreign keys the schema declares. When such a table has one the schema declares too, its object starts with enforcement off, for all its tables: SQLite then refuses nothing and carries out no `ON DELETE` action there, in your cloud-only tables either, so delete such rows yourself. One the schema does not declare works as SQLite has it: a deletion it refuses fails, or is [held](errors.md#held-writes) if a device sent it (made `DEFERRABLE INITIALLY DEFERRED`, it resets the object instead, each time), and synced rows it deletes or changes stay as they were on devices, as with [other writes outside Syncline](#server-writes). An object also starts with enforcement off while a foreign key in its storage names a [retired](api.md#synclinespace) table or column, on either side; a retired name you declare again as a cloud-only table does not count. Enforcement returns at a start after the last such key is gone: with its table, if that is the retired one, once Syncline drops it, or else once you recreate the table without the key.
- A foreign key column must have the same storage type as the column it points at, local-only tables included.
- A foreign key lists one column for each column it points at, and each column once, local-only tables included.
- The primary key of a synced row takes at most 512 bytes encoded as JSON (UTF-8).
- A composite key takes the order `primaryKey()` lists its columns in, each column once. The order is stored with the table and cannot change.
- Devices and the cloud compare the keys of synced tables byte for byte. In an existing synced table, such as one you created yourself, a `COLLATE` other than `BINARY` on a key column fails opening the same way as a changed storage type, and in the cloud the object throws when it starts. A cascading delete matches foreign key columns byte for byte too, and a bucket its columns, whatever their `COLLATE`; on a column whose `COLLATE` is not `BINARY`, either reads the whole table.

On a device, an insert that leaves out a primary key column of a synced table fails, unless the column has a default. A server write must give every primary key column of the table it writes, defaults included, or it throws. `autoIncrement` on a synced table, or `$onUpdate` on its key column, throws when the app opens the database. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw.

A foreign key to another column fails opening the space: `downloadError` is set, and for the private space `waitForReady()` and `sync()` reject too. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw.

A foreign key column of another storage type, or a foreign key listing another number of columns than it points at or a column twice, throws when the app opens the database. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw.

A column listed twice in `primaryKey()` throws when the app opens the database. Key columns listed in an order other than the stored one fail opening the same way as a changed storage type; list them in the stored order. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw for both.

A primary key that is too long fails the write with `ValidationError`.

### Indexes and defaults

- Partial and expression indexes are not supported.
- `unique()`, `.unique()`, unique indexes, `check()`, and generated columns are not supported, as Syncline creates tables without them. A uniqueness of exactly the primary key's columns is allowed, as the key keeps them unique; Syncline creates no index for it, so declare an `index()` to look rows up by its column order. In the cloud, a table declaring one of the others, cloud-only tables included, makes the object throw when it starts.
- A column the schema declares that an existing table, such as one you created yourself, holds as a generated column fails opening the same way as a changed storage type, and in the cloud the object throws when it starts: drop the generated column from the table, or declare the table without it. A generated column the schema does not declare stays, outside sync; on a device, a download rebuilding a synced table drops it (see below).
- Index names ignore case, and the tables of one space cannot declare two indexes of one name. Local-only tables count with the private space.
- Default values must be constants: finite numbers, and text without a NUL or a lone surrogate. Others throw when tables are created, as does a default of a synced column that its own rules refuse, such as a value outside its `enum`. A default that maps to no value, such as a function given to a JSON column, is no default rather than an error: declare a computed default with `$defaultFn`.

Breaking a rule throws when the app opens the database, except two indexes sharing a name, which fail opening the same way as a changed storage type.

An index whose name, ignoring case, another index in the database already holds, such as an index of another space, one your app created, or one you no longer declare, is not created, and its table goes without it. An index you stop declaring stays in the database, as does the index on the first column of a foreign key you remove. A full download renames the indexes it copies, adding `#` and digits; an index whose own name ends that way is not recognized afterwards, so a later change to its columns leaves the old index beside the new one.

### Values

- The synced columns of one row total at most 1,900,000 bytes. Cloud-only columns do not count, but the whole row the cloud stores, cloud-only columns and the retired columns it keeps included, must fit Cloudflare's 8 MB row limit: past it, the cloud holds the upload. Every write checks the synced columns' limit, so a row a server writes stays editable on devices: a local write past it throws, and the cloud holds an upload past it. A row stored past it before, such as by a server write of an earlier release or your own SQL, can only be deleted or brought within it; any other write that changes the row fails. So do a server `update` of the row, an `upsert` giving only its key, and an uploaded insert of it, even when they change nothing. A device running an older release counts the columns only a newer release declares as JSON text, so near the limit it can refuse a local write the cloud would take.
- Text must be valid UTF-16. Lone surrogates are refused.
- Numbers must be finite. NaN is refused, and so is an invalid `Date`, which becomes NaN. A query given a NaN parameter throws too.
- Integer columns hold values within ±9,007,199,254,740,991, the range JavaScript numbers hold exactly.
- Timestamp columns hold only times a `Date` can hold.
- A `text({ length })` column holds at most that many UTF-16 code units. The length must be a whole number from 1 to 4,294,967,295, or the table throws when it is created.
- A server write takes each value as its column declares it: text, a number, a boolean, or a `Date`, and any value JSON can encode for a JSON column. A value of another type, such as text for a number column or a number for a boolean column, is refused. To store a time as a number, declare a plain `integer()` column.
- On the device, a value given to raw SQL must be a number, text, a boolean, null, or a `Uint8Array`. Others throw, such as a `bigint`, an array, or a `Date`. Values written to columns are converted by their column first.

A local write breaking a rule throws and rolls back. A server write breaking a rule throws `ValidationError`, except that the type, lone surrogates, and NaN of values given as SQL expressions or filled in by `$defaultFn` are not checked.

## Writes

### Size

- One local write holds at most 8 MiB (UTF-8).
- One write changes at most 100,000 rows. Rows removed by cascading deletes count too, and a row a server write changes several times counts each time.
- The primary keys of one write total at most 16 MB encoded as JSON.

A local write past a limit throws and rolls back. A server write throws and rolls back, even if it catches the error and goes on.

If a cascading delete is too large, delete the child rows in batches first.

### Server writes

- Write a few thousand rows per server write at most.
- A write that runs past the CPU time limit resets the object.
- An `update`, and an `upsert` changing some column of an existing row, rewrite every column given and its index entries, changed or not: the row and each of those index entries are billed as a row written. Give only the columns that change.
- Write synced tables in the cloud only through server writes. Syncline sends devices and exports the rows its own writes change, as they then are, so a trigger's change to the row Syncline writes goes with it. Anything else a trigger, or SQL of your own, writes to a synced table is not sent, and a trigger changing the primary key of the row Syncline writes makes the row disappear from devices that hold it and from exports, while full downloads get it under its new key; a later `update` of the new key, or in the private space a [data check](#data-checks), brings it back to devices. A later `update` of a row, or an `upsert` giving only its key, sends that row as it then is. A row deleted outside Syncline, or moved out of a shared space bucket, stays on devices until they download it again: a full download, `resync()`, a [data check](#data-checks) in the private space, or its table downloaded again. Exports keep it until they export the space from scratch. Triggers in the cloud may write tables only the cloud has.
- Shared spaces accept only server writes, up to 10,000 rows each. A row an `upsert` leaves unchanged does not count, yet costs CPU all the same: keep to a few thousand rows per write either way.

For scale: inserting 10,000 rows into one bucket of a shared space took about 2 seconds of CPU. Moving each of them to another bucket took about 5 seconds.

### Upload quotas

Two optional limits protect a private space from runaway uploads:

- `writeQuota` refills `rate` rows per second, up to `burst` rows. It counts the rows each uploaded write itself changes, before consecutive writes are billed as one: a deleted row counts once, however many rows its deletion cascades to, and a write the device sends again counts once. It is kept in memory and starts full whenever the object starts again, as after about 10 seconds without requests it may [hibernate](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), so it limits bursts only; `dailyWrites` caps a whole day.
- `dailyWrites` caps the billed row writes of uploads per UTC day. Indexes and the change log count; server writes don't, but those an `onEvent` callback makes during an upload may count with it.

Neither is set by default, so you are billed for every row a device stuck writing in a loop uploads. Set `dailyWrites` to a few times the most billed row writes one of your users makes in a day.

Past either one, the cloud closes the connection with 1013. The device retries later, and `uploadError` is set. Past `dailyWrites`, a device with writes to upload reconnects about every 15 seconds until the next UTC day: each time it asks `token` again, downloads what changed, and is closed again on uploading. [`onEvent`](errors.md#events) receives `connection.closed` with reason `over quota` (`writeQuota`) or `daily writes` (`dailyWrites`); alert on these to catch a runaway device.

### Connections

A private space accepts 32 concurrent connections (`connections`). A new connection closes those whose token has expired, then, past the limit, the oldest one, and that device waits a random time up to 30 seconds before reconnecting. Devices beyond the limit that stay online take turns.

### Held writes

The cloud holds a pushed write it cannot run, for example one breaking a rule above. The app hears about it through `onHeld`. Resubmit or discard it in the cloud with `resubmit`. Writes uploaded together that fail as one run again one at a time, which is billed for both tries.

## Downloads

### First download

- A first download needs about 1.1 times the final database size in free disk space, plus about 64 MiB.
- Downloading everything again over existing data needs about 2 times, plus about 64 MiB.
- An interrupted download resumes from where it stopped.
- A download that replaces the synced tables, or one of them (a full download, or a table downloaded again), can drop the triggers the app created on them: it does when it arrives in several parts or brings many rows, and the rows it brings in do not fire them. What your triggers keep in step then no longer matches the synced tables: when you create the triggers again, rebuild it from them. For an external content FTS5 index, run its `'rebuild'` command. Unique, partial, and expression indexes are not recreated. Such a download also rebuilds the synced tables, and a column's `COLLATE` in a table your app created itself does not survive it, changing comparisons on that column; nor does a generated column, so queries naming it fail. Let Syncline create synced tables.

### After a cloud deploy

Adding a table, adding a synced column, or changing a bucket rule makes each device download that table again. Devices keep showing the old rows until the new ones land.

A device that stays connected to a private space through the deploy hears about it when the space next does any work, such as a write or another device connecting. The cloud then closes its connection (4000) and it downloads and reconnects.

### Data checks

Private spaces check device data against the cloud when newly installed, after a reset, and 7 days after the previous round completed, while no writes are pending. Each device requests at most 1,000,000 rows per day (`checksumRowsPerDay`). Large spaces take several days per round.

A mismatched section is downloaded again. Pending writes are kept.

Shared spaces are not checked. To download one again, call its `resync()`.

## Cloud storage

- One space holds at most 10 GB. Past that, writes fail and uploads keep failing (`push.failed`).
- The cloud stores each synced table by its primary key (`WITHOUT ROWID`), so adding a row bills 1 row written. A row of about 1,000 to 1,500 bytes, primary key included, spills into a 4 KB page of its own and takes about 2 to 4.3 times the storage of a plain table (3.3 times for rows of 1,000 characters, measured on Cloudflare), so the space reaches 10 GB sooner. Other rows take at most about 12% more, and small rows less.
- The cloud keeps a history of changes up to the greater of roughly 64 MiB and 1/4 of the data. A device offline for longer than that history downloads everything again, keeping its pending writes. [`truncate({ toLatest: true })`](api.md#truncateoptions) deletes it up to the latest write, such as after a bulk import.

## Shared spaces

- A device's subscription takes at most 8,192 bytes encoded as JSON, sorted bucket names included, and at most 256 bytes per bucket. That is about 150 buckets when rules have one UUID parameter. Past either, `forwardShared` throws and the device's request fails.
- The space name, with the suffix of its last shard (`#15` with the default 16 shards), fits in 1,024 bytes (UTF-8). A space with a longer name throws when it starts.
- Live connections are spread over 16 broadcast shards by default (`shards`), and at most 10,000 shards. Another count throws when a request reaches it. Every server write sends one billed request to each shard and waits for all of them: while a shard does not answer, each write waits up to 10 seconds for it, and a write arriving meanwhile up to 20 seconds. The write itself is committed before it waits.
- Unlike a private space, a shared space does not limit connections: every device `verify` accepts can connect, and every download the cache misses reaches the one shared space object, and one download request fetches up to 32 chunks. Limit the requests of each user on the route to `forwardShared`, for example with [Workers rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
- Plan for about 1,000 devices online at once per shard, and raise `shards` beyond that. Measured on Cloudflare, a change reaching all 1,000 devices on one shard added about 70 ms to the server write.
- Each rule with a filter or bucket columns adds 1 billed row write per insert, and per update of the columns it uses. A rule whose only condition is bucket columns leading the primary key, in any order, adds none.
- The space also counts the rows of each bucket: a write that changes how many rows a bucket holds bills one more row write for that bucket, or two when it empties the bucket.
- The SQL of the rules covering one table fits in one 100 KB statement: about 2,300 rules without a filter or bucket columns, fewer with them, with longer rule names, or with many or long column names. `SynclineSharedSpace` throws beyond that, and for rules whose combined SQL SQLite refuses to compile, such as a long chain of `OR` conditions nested too deep.
- New devices start from the nearest saved point, recorded every 1,000 modified rows by default (`chunkRows`).
- After a deploy changes which rows a rule covers, the cloud recounts the table in steps of up to 20,000 rows.
- Unlike the private space, a shared space does not check that the app declares its tables as the cloud does. Declare each shared table the same on both sides: where a column's storage type differs, values SQLite can convert are stored converted, and the others stay out of the table and are reported.

## Timing

- **Live updates.** Changes reach connected devices directly when a message fits in 24,000 bytes (UTF-8). Larger changes make devices download them instead. In a shared space, one change goes directly to devices up to 16,000,000 characters in total on each shard; devices sharing a subscription that no longer fits all download it.
- **Stalled connection.** If no data is received for 30 seconds, the device gives up on the attempt and retries.
- **Heartbeat.** The device sends a ping after being idle for 25 seconds, and if no message arrives within 30 seconds, it reconnects. Pings pause while a large upload is sending, for as long as its bytes take at 1 KB/s.
- **Reconnecting.** Retry n waits a random time up to max(spread, min(30 seconds, 1 second * 2ⁿ)). A download that fails before connecting, after storing at least one part of it, waits as the first retry does and is not counted in n. Shared spaces spread reconnects at 500 devices per second on each shard.
- **Exports.** Exports run 60 seconds after a write (`exportDelay`), back off up to 1 hour on failure, and run exports for at most 10 minutes per alarm (`exportBudget`). Each exporter also bills a few row writes to schedule its export after a quiet spell, and a few more when the alarm runs it.
- **Point-in-time recovery.** Private spaces can restore any point in the last 30 days (`restoreSpace`). Shared spaces cannot.

## Things to know

- **Signing out.** Opening the database for another `userID` clears the previous user's data. It fails with `PendingWritesError` instead if that user still has writes to upload.
- **App triggers.** Triggers on synced tables fire again whenever the device undoes and redoes a write: as each `write` commits, and each time a change arrives in the private space or the database opens while the write is pending. Undoing applies the opposite change, so keep each trigger symmetric: undo on delete what it does on insert, and write the new values on update; a trigger that inserts a row with the same key each time and never deletes it fails every `write` that inserts. Have triggers write local-only tables or a virtual table such as an FTS5 index: writing another table with a primary key fails the `write`, and writing a synced table can too. A `write` can also change a virtual table itself; the change stays on the device. When the device writes a row that already exists, such as redoing your insert of a row the cloud inserted too, it updates the row: `BEFORE INSERT` triggers fire, then update triggers if the table has columns besides its primary key, but no `AFTER INSERT` trigger. A trigger that only adds, such as an audit log, adds again each time, and a trigger rebuilds the rows it keeps in step, overwriting your changes to them while the write is pending; run such logic in your app around `write` instead. `onChange` does not always hear of the tables your triggers write (`WITHOUT ROWID` tables, or a shared space's download landing, for instance), and names an FTS5 index's internal tables rather than the index; refresh what you read from them when the synced tables they follow change. A trigger that raises an error [can block downloads](edge-cases.md#a-trigger-that-raises-an-error-can-block-downloads).
- **Many pending writes.** The device undoes and redoes every pending write each time a change arrives in the private space and each time the database opens; reads and writes wait meanwhile. With thousands of one-row writes pending, each time takes tenths of a second. One `write` of many rows is redone faster than many writes of one row each.
- **Billed rows.** An uploaded write is billed 2 row writes besides the rows it changes, index rows included. A column an uploaded update gives the value it already holds is not written, nor are its index rows. One `write` of 100 rows costs 102. Consecutive writes uploaded together are usually billed as one write that changes each row once; a write that deletes rows is always billed on its own: 100 writes of one row each cost 102, and 100 writes to the same row cost 3. Uploaded one at a time, 100 writes of one row each cost 300. Writes made while an earlier upload waits for the cloud upload together, a large backlog in several uploads billed this way each; [`uploadDelay`](api.md#opensynclineoptions) groups more.
- **Foreign keys on your own tables.** On a device, SQLite does not enforce them. A synced row your table points at can be deleted.
- **Changing tokens.** Call `reconnect()` when a user's permissions change. In shared spaces, live updates follow the old access until the device's next download, at the latest a minute after the old token expires; downloads check the token at the start of each request, which then goes on under the access it started with, at most until that token expires.
- **Web.** Only one browser tab per site [can open the database](errors.md#the-web-app-works-in-one-tab-only). A site keeps at most 5 databases: opening another fails until `delete()` removes one.
- **Download progress** is an estimate.
- **Disk.** On iOS and Android, the device keeps a write-ahead log next to the database file, and folds it into the file each time it passes about 64 MiB.

## Requirements

- **Cloudflare:** Durable Objects with SQLite storage, and a compatibility date of 2026-04-07 or later.
- **iOS and Android:** a development build. Expo Go is not supported.
- **Web:** a browser with OPFS support in Web Workers (`createSyncAccessHandle`).
- **Expo:** `expo` ^58.0.14.
- **React:** `syncline/react` needs `react` ^19.3.0 and `@tanstack/react-query` ^5.104.0.
- **Background sync:** `syncline/expo/background` needs `expo-background-task` ~58.0.11 and `expo-task-manager` ~58.0.12.
- **Drizzle:** `drizzle-orm` 1.0.0-rc.6.
