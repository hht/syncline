# Edge cases

English | [简体中文](zh-CN/edge-cases.md)

Rare situations. Each takes an unusual release sequence, a mistake, a platform fault, or an extreme size, so most apps never meet them. The rules every app meets are in [Limits](limits.md).

## Schema and values

### A local-only table can reuse the key of a deleted row

`autoIncrement` on a local-only table does not stop keys from being reused: after the row with the largest key is deleted, the next insert gets that key again.

### Names every JavaScript object has cannot be used

A table or column named like a property every JavaScript object has, such as `constructor` or `toString`, throws when the app opens the database. In the cloud, `SynclineSpace` and `SynclineSharedSpace` throw.

### BigInt values throw the engine's own error outside server writes

BigInt values are refused. A server write given one for a synced column throws `ValidationError`, as for any value of another type than its column. A query or a local write given one throws `DrizzleQueryError` instead. Its `cause` is the engine's own error in the cloud, and the error for an unsupported parameter on the device.

### Negative zero is stored as zero

`-0` is stored as `0`.

## Tables entering and leaving sync

### A table leaving the private space without being retired keeps its rows

A table that leaves the private space without being retired keeps its rows until it returns or the signed-in user changes.

### Retiring a table drops it only if a space declared it at its last open

Retiring a table drops it only if some space declared it when that space last opened. Pending writes do not stop it.

### A retired column your own view, trigger, index, or constraint references stays

SQLite cannot drop a column that something of your own references: a view, a trigger, a partial or expression index, or a `UNIQUE`, `CHECK`, or generated column constraint. Opening then keeps the column and its values, no longer synced, and reports it on the first such open. Rows updated since keep their value in it. New rows hold the column's default, as do rows a full download, or a download of part of a table again after a failed checksum, writes anew. Drop or change what references it, and the next open drops the column.

While it stays, a constraint of your own on the column applies to rows that hold its default. Declared `NOT NULL` without a default, it refuses every insert; declared `UNIQUE`, it refuses a second row with the same default. Your app's writes then fail, and rows the cloud sends are [set aside](#a-value-the-local-column-cannot-hold-is-set-aside).

### A table a shared space stops declaring is wiped

A table a shared space stops declaring is wiped when that space opens. So is a table that turns local-only from a shared space.

### Some tables no longer declared are left alone

A table removed from `localOnly` that was never synced is left alone. So are the tables of a shared space the app no longer opens.

### A table returning to sync or changing spaces is wiped and downloaded again

A table returning to sync, moving to another space, or already holding rows when a space first declares it is wiped before any read and downloaded again. Pending writes are kept.

### Renaming a synced table onto another declared table goes undetected

Renaming a synced table onto the name of another declared table goes undetected. The space keeps its rows as the other table's.

### A table moving between synced and local-only keeps its key behavior

A table keeps the key behavior it was created with. One created local-only still fills in a missing integer key after it becomes synced, the same key on every device, so give every insert its key. One created synced still refuses a missing key after it becomes local-only.

## Devices

### A token close to expiry is not renewed early

A device reconnects for a new token between 1 and 4 minutes before its token expires, but only when the token had more than 4 minutes left as the device connected.

A token with less time left is used until it expires. The cloud then closes the connection with code 4001, which shows in `downloadError`, and the device reconnects with a new token. A shared space closes the connection within a minute of the expiry; a private space closes it at its next change or upload, or when another device connects.

Nothing is lost. To keep the code out of `downloadError`, have `token` return tokens with more than 4 minutes left.

### Dropping pending writes can clear the synced tables

`resync({ discardPending: true })` undoes the pending writes at once and keeps the other rows visible until the download lands.

If a pending write cannot be undone, Syncline clears the synced tables instead and reports why to the app's error handler. The download then fills them again. A write cannot be undone when synced tables were changed outside Syncline, or when [a trigger of yours raises an error](#a-trigger-that-raises-an-error-can-block-downloads).

### A trigger that raises an error can block downloads

A trigger on a synced table that raises an error when Syncline changes rows can block downloads, or opening the database. Remove the trigger, or stop it from raising when Syncline changes rows.

### Names that differ only by case are one name

Table names ignore case, as in SQLite. That holds across `schema`, `localOnly`, `cloud`, the schemas of shared spaces, and `retired`, on devices and in the cloud:

- Two tables whose names differ only by case cannot both be declared. A definition in `cloud` replaces the synced table of exactly its name.
- A name that differs from a retired name only by case is that retired name, so it cannot be declared.
- A table must be declared under the case it is stored as. Otherwise opening fails on a device, a shared space shows the failure in its `downloadError`, and the object throws in the cloud.
- A name in `retired` matches the stored table or column whatever its case.

Keep the spelling a table was first created with.

### Content freed before a user switch can stay in free space

Switching users zeroes the wiped rows on disk. The parts of the file SQLite freed earlier are not zeroed and may hold rows deleted before, or old copies of others, until overwritten.

If another program has the database file open, such as a second SQLite library reading it, the wiped rows can stay on disk.

### An app that keeps writing without ever syncing eventually cannot download

An app that writes on about 48,000 launches without ever syncing can no longer download.

### A device offline while rows change again and again downloads more than everything

A device that comes back while the cloud still holds the history since it left downloads the changes, not everything. Each part of that download carries the current value of every row changed in the history it covers, so a row changed many times can arrive once per part. When a few rows change very often, such as a counter, this can be far larger than downloading everything; the history the cloud keeps bounds it.

### A full download restarts while the space writes more history than it keeps

A full download arrives in parts. If the space writes more changes during it than the history the cloud keeps, as in [Cloud storage](limits.md#cloud-storage), the download starts over. It finishes once writes slow down; a single private space rarely writes that much. Calling [`truncate()`](api.md#truncateoptions) can also delete the history a full download in progress reads, restarting it.

### An app update during a download can restart it

An app update that changes columns or indexes of tables being downloaded restarts the download.

### A value the local column cannot hold is set aside

A value the local column type cannot hold is set aside with a warning. A row arriving with one is hidden from queries.

### Rolling back both sides after a column was added stops syncing

Rolling back both the cloud and the app after devices synced a release that added a column keeps those devices retrying without syncing. They resume once the cloud declares the column again or the app lists it in `retired`. Pending writes are kept.

### An atomic group holds once every device declares it

A device on an app release without a group in [`atomic`](api.md#opensynclineoptions), or a write made before the app updated, uploads only the columns it changes. Until every device runs a release declaring the group, a concurrent write can still mix with such a write.

Server writes are not grouped: one giving only some columns of a group mixes with what a device uploaded. Give every column of the group.

### A silent disconnect during a large upload goes unnoticed for a while

A silent disconnect while pings pause for a large upload goes unnoticed until the pause ends: up to about 2.3 hours for one 8 MiB write.

### A cancelled download on iOS and Android still finishes in the background

On iOS and Android, each download cancelled, as by `resync()`, `reconnect()`, or `close()`, keeps receiving its chunk, up to about 15 MB, then drops it. Several cancelled in quick succession all keep receiving at once.

### A write that cannot finish uploading holds back the writes after it

A write uploads in one piece: a disconnect during its upload starts it over on the next connection. On a link that drops before a write finishes uploading, that write and the writes after it never upload. Keep large content in object storage such as R2 and sync a reference to it.

### A pending write that cannot be read back stops the device

Only Syncline may change its own tables (`_syncline_*`). If a pending write stored there cannot be read back, the device cannot sync or open the database, except for another user with `discardPending: true`. Delete the local database with `delete()` to recover; pending writes are lost.

### A failed read of the pending count keeps the previous number

If reading the number of pending writes fails, `status().pending` keeps the previous number until a later read works, and `sync()` rejects with the error: calls waiting at that moment, and a call whose own read fails. The write still uploads.

### After a panic, close the database before opening it again

A panic in Syncline's engine is a bug. Calls fail, and `downloadError` shows `Syncline sync thread panicked` on iOS and Android, or `Syncline core panicked` on the web. Writes already made are kept.

On iOS and Android, an instance that panics after opening stays open: opening the name again throws until you call `close()` on it, and a background `syncOnce` keeps failing on it. On the web, the next `openSyncline` starts a fresh engine.

### Android backs up the database with the app

On Android, the database is in the app's `databases` directory, which Auto Backup includes by default. While an app's backup data is over 25 MB, Android backs up none of it.

To keep backing up your other data, exclude `<name>.db`, `<name>.db-wal`, and `<name>.db-shm` in the `database` domain of your backup rules. Restoring a backup is safe: the device uploads the writes it holds, and the cloud runs each write once. See [Auto Backup](https://developer.android.com/identity/data/autobackup).

### iOS Complete data protection stops sync while the device is locked

On iOS, the database file takes the app's Data Protection class. With Complete protection (`NSFileProtectionComplete`), files cannot be read or written while the device is locked, so Syncline cannot sync until the device is unlocked. See [`complete`](https://developer.apple.com/documentation/foundation/fileprotectiontype/complete).

### With suspense on, a query can miss a change while the provider mounts

If your `QueryClient` defaults turn on `suspense`, `useQuery` starts reading before `SynclineProvider` has mounted and listens for changes. A change that lands between that read and the mount does not refresh the query: it shows the older rows until its tables change again. Syncline does not use suspense itself.

## Shared spaces

### Switching users clears a shared space even when it then fails to open

`openShared` with another `userID` than last time clears the rows the previous user saw, before any query made after the call runs. It does so even if the space then fails to open, such as after a release changed a column type, so those rows never stay readable.

The rows stay only when the declaration itself is refused, such as a table name another space uses or a retired name.

### Removing buckets downloads everything again

Adding buckets to a subscription downloads only the new buckets. Removing buckets downloads everything again; old rows stay visible until it lands.

### Changing the shard count makes every device download once

Changing `shards` makes every connected device download once. When lowering it, devices on a removed shard get no live updates until up to a minute after their token expires.

### Online devices hear about changed rules late

After a deploy changes rules, online devices hear about it within 1 hour.

### A server write cut short by a restart can reach devices late

A server write cut short by a restart of the shared space (the write throws) may reach connected devices only when the space next handles a request, or at its hourly wake-up, up to 1 hour later. Retrying the write delivers it at once.

### After a rebuild, devices may first get old data from cache

After a shared space is rebuilt, devices may first get old data from cache. The cloud then makes them download again.

### A download resumed later can briefly show rows deleted since it started

A download that stops partway, for example when the app closes, resumes where it stopped. For up to 1 day, its remaining pieces can come from cache as they were when it started, or shortly before, including rows deleted or moved out of the device's buckets since then. A new download, such as on another device with the same subscription, can get the same pieces. The device removes such rows once the download finishes and it catches up.

### Shards past the subrequest limit get a change late

One request can await about 625 publishes before reaching Cloudflare's subrequest limit. Shards past the limit get the change about 1 second later.

### No device can subscribe to an oversized bucket

Rows a new rule places in a bucket over 256 bytes stay in the space, but no device can subscribe to that bucket.

### A connecting device can rarely stay behind the latest change

A connecting device can stay behind the latest change until the next change reaches it or its token expires and it reconnects. It takes, in order: a live update the cloud gave up on (it timed out, or the shared space restarted) reaching a shard after that shard restarted, then the shard failing to look up the latest change as the device connects.

### A filter failing on a stored row stops its buckets

A `where` can fail on some rows only, such as `json_extract` on text that is not JSON, or a function [refused at start](../guides/bucket-rules.md#what-where-can-read) behind a condition. The space still starts. Writing a row it fails on throws.

If a stored row makes it fail, these fail until a deploy changes the rule:

- Pulls of that rule's buckets.
- Server writes to that row, deleting it or a parent it cascades from included.
- Background work: building indexes and dropping old ones, dropping retired tables, and counting bucket rows for download progress. `upkeep.failed` reports it at every retry.

Guard such a `where`, for example `json_valid(meta) AND json_extract(meta, '$.status') = 'published'`.

### A broken view or trigger blocks new filters

A shared space checks each new or changed `where` when it starts. The check fails if the Durable Object's storage holds a view or trigger that fails to resolve, such as one reading a table that was dropped. The error names the view or trigger, and the space does not start until you fix or drop it.

## Cloud

### A cloud-only column of an unusual type fails on existing tables

A cloud-only column declared as `text()`, `integer()`, `real()`, or `blob()`, in any mode, can be added at any time.

Other declarations, such as `text({ length: 40 })` or `numeric()`, work only in a table created with them. Added to an existing table, such a column makes the object throw when it starts. So does a synced `text({ length })` column kept as cloud-only after it leaves the schema.

A newly created space accepts the same declaration, so it can pass local development and fail once deployed. Declare the column with one of the four types above.

### Cascading deletes read about twice the rows

Cascading deletes read about twice the rows of a plain delete.

### A new foreign key slows cascading deletes until its index is built

A foreign key added to an existing table makes cascading deletes scan the child table until its index is built.

### Quotas let some batches past their limit

`writeQuota` runs a batch larger than `burst` once the quota has refilled to `burst`. `dailyWrites` runs a batch while under the cap, even if the batch goes past it.

### A task that keeps resetting the object pauses for a day

A task that keeps resetting the object pauses for a day after 3 tries in a row, and the failure is reported. A paused task still waits out the day after you deploy a fix. For a `scheduled` callback, `unschedule` then `schedule` runs it as planned.

### Building an index on a very large table can run past the CPU time limit

Building an index on a very large table can run past the CPU time limit. A deploy builds one when it adds or changes a rule's `where` or `by`, adds a table to a rule, or adds a foreign key. Measured on Cloudflare, a bucket rule's index on 800,000 short rows took about 0.7 seconds of CPU, growing slightly faster than the rows: the default 30 seconds runs out before 30,000,000 such rows, and sooner for wider rows. Before such a deploy on a table of more than a few million rows, raise `limits.cpu_ms` in wrangler, up to 5 minutes.

A build that runs past the limit is rolled back, but its rows written are still billed, up to one per row of the table. It is [tried 3 times, then once a day](#a-task-that-keeps-resetting-the-object-pauses-for-a-day), until it fits, billing each time, and `upkeep.failed` reports each pause. Later index builds and drops wait behind it.

### A new space has no restorable history at first

A newly created space has no restorable history for about the first minute.
