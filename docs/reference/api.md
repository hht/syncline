# API

English | [简体中文](zh-CN/api.md)

Every export, by package entrypoint.

| Entrypoint | Runs in | Exports |
|---|---|---|
| [`syncline/expo`](#synclineexpo) | The app | `openSyncline`, `syncOnce` |
| [`syncline/react`](#synclinereact) | The app | `SynclineProvider`, `useQuery`, `SynclinePause`, `useSyncline`, `useSyncStatus` |
| [`syncline/expo/background`](#synclineexpobackground) | The app, on iOS and Android | `defineBackgroundSync`, `startBackgroundSync`, `stopBackgroundSync` |
| [`syncline/metro`](#synclinemetro) | Your Metro configuration | `withSyncline` |
| [`syncline/cloudflare`](#synclinecloudflare) | Your Worker | `SynclineSpace`, `forward`, `restoreSpace`, `eraseSpace`, `d1Exporter`, and the [shared space](#shared-spaces) exports |
| [`syncline/cloudflare/jwt`](#synclinecloudflarejwt) | Your Worker | `jwtVerifier` |

Most apps need only `openSyncline`, `SynclineProvider`, `useQuery`, and `useSyncline` in the app, plus `SynclineSpace` and `forward` in the cloud. Start with the [Quick start](../../README.md#quick-start), and read [Limits](limits.md) before you design your tables.

The code on this page comes from the example under [`examples/`](../../examples).

## `syncline/expo`

iOS, Android, and web share this entrypoint and its options. On iOS and Android the database and sync run in a native module; on web they run in a Web Worker that Syncline bundles.

### `openSyncline(options)`

Opens the local database, creating it on first use, and starts syncing the signed-in user's private space.

```ts
  const syncline = openSyncline({
    name: 'app',
    userID,
    schema: { note, request, requestResult },
    readOnly: [requestResult],
    url: 'https://api.example.com/sync',
    token,
  });
  await syncline.waitForReady();
```

It returns a [`Syncline`](#syncline) at once and opens the database in the background. Await `waitForReady()` before relying on it.

| Option | Type | Description |
|---|---|---|
| `name` | `string` | Database name: non-empty text without `/`, `\`, NUL, or a lone surrogate. The file is `<name>.db`. Use one database per app. |
| `userID` | `string` | ID of the signed-in user, a non-empty string. An app with one user passes a constant. See [Switching users](#switching-users). |
| `schema` | `{ tableName: drizzleTable }` | Synced tables. Opening creates them and adds new columns. [Schema](limits.md#schema) lists what a table can declare. A table that already holds rows when first declared, such as one moved from `localOnly`, is wiped and downloaded: see [Tables entering and leaving sync](edge-cases.md#tables-entering-and-leaving-sync). |
| `url` | `string` | Address of the private space's sync route: `https://`, without query parameters or `#`. The device connects to it and downloads from it. |
| `token` | `() => Promise<string>` | Returns the user's token. See [Tokens](#tokens). |

<details>
<summary>More options</summary>

| Option | Type | Description |
|---|---|---|
| `localOnly` | `{ tableName: drizzleTable }` | Tables kept on this device and never synced. Moving a table into or out of this list can wipe its rows: see [Tables entering and leaving sync](edge-cases.md#tables-entering-and-leaving-sync). |
| `validation` | `Map<drizzleTable, StandardSchema>` | A schema per table, checked on every write. A key that is not a table, or another table object than the one `schema` or `localOnly` declares under its name, throws; tables of other names are ignored. It must answer synchronously: a schema that returns a Promise fails the write, as do `issues` that are set but not an array and an issue whose `message` is not text or whose `path` is not an array of text, finite numbers, symbols, or `{ key }` holding one of them. |
| `readOnly` | `drizzleTable[]` | Synced tables only the cloud writes. A local write to one throws and rolls back. Each must be in `schema` and can reference only read-only tables, or `openSyncline` throws. Pass the same list in the cloud. |
| `atomic` | `drizzleColumn[][]` | Groups of columns whose values only make sense together. A write changing any column of a group uploads the whole group, so when devices write it concurrently, it ends as one write left it rather than mixing columns of several. Each group holds at least two columns of one table in `schema` that is not read-only, none in its primary key, and a column belongs to one group at most, or `openSyncline` throws. Until every device runs a release declaring a group, it can still mix: see [Edge cases](edge-cases.md#an-atomic-group-holds-once-every-device-declares-it). |
| `retired` | `string[]` | Tables and columns (`'table.column'`) removed from sync for good. Opening drops the retired columns (one that something of your own references [stays](edge-cases.md#a-retired-column-your-own-view-trigger-index-or-constraint-references-stays)), and the retired tables a space declared when it last opened: see [Tables entering and leaving sync](edge-cases.md#tables-entering-and-leaving-sync). Pass the same list in the cloud. A retired name can never be declared again, in any list or for a table of your own: use a new name. See [How do I change my schema?](faq.md#how-do-i-change-my-schema) |
| `discardPending` | `boolean` | Drops the previous user's pending writes when `userID` changes. See [Switching users](#switching-users). |
| `allowCleartext` | `boolean` | Accepts `http://` URLs for the private space and shared spaces. Tokens and rows travel unencrypted: use it only for local development, such as against `wrangler dev`. |
| `checksumRowsPerDay` | `number` | Rows the [data check](limits.md#data-checks) may verify per day, default 1,000,000. The cloud reads them, which is billed. |
| `uploadDelay` | `number` | Milliseconds a write waits before it uploads, so writes made meanwhile upload together and are usually [billed as one](limits.md#things-to-know). Later writes don't extend the wait, and `sync()` and `resync()` upload at once. Other devices see writes up to this much later, or later still while the app is suspended. A positive integer of at most 2147483647, or `openSyncline` throws. |

</details>

- **Two ways to fail.** `openSyncline` throws for what it can see in the options alone: an option of another type or outside its range, an empty `userID`, or a table declaration breaking a rule such as an unsupported column type. What only shows once the database opens, such as a column whose type changed, rejects `waitForReady()` instead. [Schema](limits.md#schema) says which rule fails how, and [`waitForReady()` rejects](errors.md#waitforready-rejects) lists the other causes.
- **iOS and Android: one open instance per name.** Opening a name that is already open in the foreground throws. Call `close()` first.
- **Web: one database per tab, one tab per site.** Opening a database closes the one this tab has open, whatever its name; calls on the closed one fail with `Local database is closed`, and its `status()` keeps the last value it had. A second tab [cannot open the database](errors.md#the-web-app-works-in-one-tab-only).

#### Switching users

Opening for another `userID` than last time clears the previous user's private data and local-only tables. Shared spaces are kept.

If the previous user still has writes waiting to upload, opening fails with [`PendingWritesError`](errors.md#pendingwriteserror-when-opening-the-database) and clears nothing. So upload them before the user signs out:

```ts
  if (syncline.status().pending > 0) await syncline.sync();
  await syncline.close();
```

`close()` uploads nothing itself, and `status().pending` reads `0` until the first status after opening arrives. See [How do I sign a user out?](faq.md#how-do-i-sign-a-user-out) for every step.

Writes never move from one user to another while `token` returns tokens of the user the database is open for, so open the database after the user has signed in.

Each user has one private space: the `space` your cloud's `verify` returns for that user's token. If the cloud reports another space than the one this database first synced with, sync stops with [`AccountMismatchError`](errors.md#accountmismatcherror-in-downloaderror).

#### Tokens

Syncline calls `token` before each connection attempt and before each download request but an attempt's first; an attempt that sent a download request calls it once more to connect. Cache the token if getting one is slow.

- **Return a fresh token near expiration.** A device reconnects and calls `token` again between 1 and 4 minutes before its token expires. A token returned with 4 minutes or less left is [not renewed early](edge-cases.md#a-token-close-to-expiry-is-not-renewed-early).
- **Return text a request header carries unchanged.** A token must be non-empty, hold only ASCII characters from 0x20 to 0x7E (letters, digits, punctuation, and spaces), and not start or end with a space. JWTs qualify. Trim a token read from a file or a response that may end in a line break.
- **A failure is retried.** If `token` throws, resolves to anything but such text (such as `undefined`, `null`, or text ending in a line break), or takes more than 30 seconds, `downloadError` is set and the device retries with backoff. The error names the rule, not the token.
- **On sign-out, call `close()`.** Don't throw from `token`: the device would keep retrying.
- **Return only tokens of the database's `userID`.** Before a first sync, the cloud's answer to another user's token records that user's space for the database, and the writes waiting upload to it.

<details>
<summary>Firebase Authentication</summary>

`getIdToken()` returns the cached token until it is within 5 minutes of expiring on iOS, and on web with Firebase JS SDK 13.2.0 or later. Earlier JS SDK versions refresh only within the last 30 seconds, and `@react-native-firebase` 27.1.1 uses JS SDK 13.1.0 on web. Firebase does not document when Android refreshes.

To get a fresh token on every platform, call `getIdToken(true)` when the token expires within 5 minutes.

</details>

### `Syncline`

The object `openSyncline` returns.

| Member | Description |
|---|---|
| `name` | The database name. |
| `db` | Drizzle database for reads. It cannot write: use `write`. Raw SQL reads rows as arrays, through `db.values(query)` or `db.all(query, 'arrays')`; reading them as objects throws, and relational `db.query` is not available. The same holds for `tx`. |
| [`write(body)`](#writebody) | Runs a local write in a transaction. |
| `onChange(listener)` | Calls `listener` after synced or local-only tables change, with their names (`ReadonlySet<string>`), and after opening a shared space creates or alters any of its tables, with the names of all of them. Returns a function that removes the listener. Tables your triggers write have [exceptions](limits.md#things-to-know). |
| `tablesOf(sql)` | Resolves to the names of the tables a query reads, without running it. |
| [`waitForReady()`](#waitforready) | Resolves once the database has opened. |
| `status()` | The current [`SyncStatus`](#syncstatus). |
| `onStatus(listener)` | Calls `listener` with the status whenever it changes. Returns a function that removes the listener. |
| [`sync(options?)`](#syncoptions) | Syncs now and waits until caught up. |
| [`resync(options?)`](#resyncoptions) | Downloads the synced tables again from scratch. |
| `reconnect()` | Reconnects at once and calls `token` again. Call it when the user's credentials change, such as in Firebase's `onIdTokenChanged`. |
| `onHeld(listener)` | Calls `listener` with the writes the cloud refused to run: `{ reason, changes }[]`, where `reason` holds at most 1,000 characters. Returns a function that removes the listener. See [A write appears, then disappears](errors.md#a-write-appears-then-disappears). |
| [`openShared(name, options)`](#opensharedname-options) | Opens a read-only shared space in the same database. |
| `close()` | Stops sync and closes the database. |
| `delete()` | Closes the database and deletes its files, writes not uploaded yet included. |

#### `waitForReady()`

Resolves once the database is open and the private space has started syncing. It does not wait for the network.

It rejects with the reason the database could not open, which `downloadError` shows too. See [`waitForReady()` rejects](errors.md#waitforready-rejects).

#### `write(body)`

Runs `body(tx)` in a local transaction and resolves to what `body` returns. `tx` is a Drizzle database that reads and writes.

```ts
  await syncline.write(async (tx) => {
    const [existing] = await tx.select().from(note).where(eq(note.id, id));
    if (!existing) await tx.insert(note).values({ id, body });
  });
```

- **Await only `tx` inside `body`.** Until `body` settles, every other read and write and every change from the cloud waits. A `body` that awaits a `db` query or another `write` never finishes. Anything that waits 5 seconds behind a write logs a console warning, so keep `body` short.
- **A `tx` call made after `body` settles is refused**, such as one in a `setTimeout`: it throws that the local write has already finished, and saves nothing.
- **A failed write saves nothing.** If `body` throws or the write breaks a rule, the transaction rolls back and `write` rejects. See [A write throws](errors.md#a-write-throws).

#### `sync(options?)`

Syncs now. It resolves once the device has caught up and the cloud has confirmed every local write, at once if that is already so.

```ts
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Sync timed out')), timeout);
  await syncline.sync({ signal: controller.signal }).finally(() => clearTimeout(timer));
```

- **`options.signal`** is an `AbortSignal`: aborting it rejects the call with `signal.reason`. A signal aborted before the call starts, including while the database still connects, rejects without starting it. Aborting later only stops the wait: the call still runs, and until it ends, writes upload at once rather than after `uploadDelay`.
- **It does not wait for the network.** Offline, it starts a connection attempt at once and rejects when that attempt fails.
- **It rejects with the error the status shows** as `downloadError` or `uploadError`. Of these, only `PendingWritesError` and `AccountMismatchError` can be checked with `instanceof`.
- **After an `AccountMismatchError` stopped sync**, later calls reject with `sync has not started`.
- **After the cloud rejected uploads with [1007](errors.md#uploaderror-shows-code-1007)**, it rejects at once until the app restarts or calls `resync()`.

#### `resync(options?)`

Downloads the synced tables again from scratch and replaces the local copies. Use it when local data is damaged. The rows stay visible until the download lands.

- **`options.signal`** works as in `sync`.
- **Pending writes are kept** and upload as usual after the download.
- **`options.discardPending: true` drops them too.** Use it when the cloud keeps rejecting uploads with [1007](errors.md#uploaderror-shows-code-1007). A write still open when you call it is dropped once it commits.
- **A dropped write may already be in the cloud.** If the cloud ran it and the device never heard, the download brings its changes back.
- **Dropping can fail.** If a pending write cannot be undone, the synced tables are [cleared instead](edge-cases.md#dropping-pending-writes-can-clear-the-synced-tables).

#### `openShared(name, options)`

Opens a shared space in the same database. Devices only read a shared space; query its tables through `db` like any other.

```ts
  const shared = syncline.openShared('shared', {
    schema: { document, revision, section },
    url: 'https://api.example.com/shared',
    userID,
  });
```

| Argument | Type | Description |
|---|---|---|
| `name` | `string` | Local name of the space, not empty. Each shared space needs its own. |
| `options.schema` | `{ tableName: drizzleTable }` | The space's tables. A table belongs to one space: the private space, local-only tables, and other shared spaces cannot use its name. |
| `options.url` | `string` | Address of the route you pass to `forwardShared`, under the rules of `openSyncline`'s `url`. |
| `options.token` | `() => Promise<string>` | Optional; the private space's `token` by default. The cloud decides from the token which rows the device sees. |
| `options.userID` | `string` | Optional. The signed-in user. When it differs from last time, the rows the previous user saw are cleared before any later query runs. Without it, nothing is cleared: leave it out only [when every user gets the same buckets](../guides/shared-spaces.md#data-every-user-reads). |

It returns a `SharedSpace` with its own `name`, `waitForReady`, `status`, `onStatus`, `sync`, `resync`, and `reconnect`, which work as on `Syncline`. A shared space has no pending writes, so its `resync` ignores `discardPending`.

- **Calling it again returns the open space** when `name`, `url`, and `userID` are the same; another `token` or `schema` is ignored. A different `url` or `userID` throws.
- **It throws** for a `name`, `url`, or `userID` that is empty or holds a lone surrogate, for an argument of another type, and for the declarations `openSyncline` throws for.
- **Its `waitForReady()` rejects** when the declaration is refused (a table name another space uses, or a retired name), the database failed to open, or the `url` is invalid.
- **Its tables are created in the background.** If that fails, such as after a changed column type, `waitForReady()` still resolves. The failure shows in the space's `downloadError` while it retries.
- **Each space reconnects on its own.** `syncline.reconnect()` reconnects only the private space. See [When permissions change](../guides/shared-spaces.md#when-permissions-change).
- **Rarely met:** a user switch clears the rows [even when the space then fails to open](edge-cases.md#switching-users-clears-a-shared-space-even-when-it-then-fails-to-open), and tables that enter or leave a space are [wiped](edge-cases.md#tables-entering-and-leaving-sync).

### `SyncStatus`

What `status()` returns and `onStatus` passes: a new object on each change.

| Field | Description |
|---|---|
| `connected` | `true` when connected and caught up, receiving live changes. |
| `connecting` | `true` when started but not connected yet: getting a token, downloading, or waiting to retry. `false` while paused for an app update or stopped by `AccountMismatchError`. |
| `downloading` | `true` while a download runs. |
| `downloadProgress` | `{ downloaded, total }` from the second chunk of a download on; `undefined` otherwise. |
| `pending` | Number of local writes the cloud has not confirmed yet. `0` until the first status after opening arrives through `onStatus`. |
| `hasSynced` | `true` once this space has synced, kept across restarts. `false` until the first status after opening arrives through `onStatus`. |
| `downloadError` | `Error \| undefined`: why getting a token, downloading, connecting, or opening failed. Cleared by the next downloaded chunk or once caught up. |
| `uploadError` | `Error \| undefined`: why the cloud failed or refused uploaded writes. Cleared when later writes are confirmed. |
| `updateNeeded` | `true` when the cloud is newer than the app, or the app uses a table or column the cloud has retired. Sync pauses until an app update. Reopening the database or calling `resync()` tries again, which sets it again while that still holds. |

### `syncOnce(options, settings?)`

iOS and Android only. Syncs the private space once: connects, uploads pending writes, downloads to the latest version, and resolves. It is meant for the tens of seconds the system gives an app it wakes in the background. Most apps use [`syncline/expo/background`](#synclineexpobackground), which calls it.

- **`options`** are those of `openSyncline`; `discardPending` is ignored. **`settings.signal`** aborts the pass.
- **If this process has the database open**, it uses that instance and leaves it open. Otherwise it opens the database, syncs, and closes it, leaving no connection behind.
- **If the user opens the app meanwhile**, `openSyncline` closes the background instance and opens its own. `syncOnce` then resolves without finishing its pass, and the foreground instance syncs from then on.
- **It rejects** when `signal` aborts, when sync fails, and where `openSyncline` would throw. It rejects with `PendingWritesError` when the previous user has pending writes. The database it opened is closed.
- **iOS can suspend the app at once** when it takes back background time, so closing the database is not guaranteed to finish.
- **Shared spaces are not synced.**

### Errors

Three error classes are exported, so `instanceof` works on them.

| Class | When | Fields |
|---|---|---|
| `ValidationError` | A written row breaks its column declaration or your `validation` schema, or its primary key or the row is too large. See [A write throws](errors.md#a-write-throws). | `table`; `issues`, each with the `path` of a field (empty for the whole row) and a `message` |
| `PendingWritesError` | The database is opened for another user while the previous one has pending writes. See [`PendingWritesError` when opening the database](errors.md#pendingwriteserror-when-opening-the-database). | `userID`, the previous user; `count`, their pending writes |
| `AccountMismatchError` | The cloud reports another space than the one this database first synced with. Sync stops without uploading. See [`AccountMismatchError` in `downloadError`](errors.md#accountmismatcherror-in-downloaderror). | `stored` and `cloud`, the two spaces |

### Types

`Database` (the Drizzle database of `db` and `tx`), `Schema`, `OpenOptions` (the options of `openSyncline`), `Syncline`, `SharedSpace` (what `openShared` returns), `Held` (one element of the array `onHeld` passes), `SyncStatus`.

## `syncline/react`

Use these inside TanStack Query's `QueryClientProvider`.

### `SynclineProvider`

`<SynclineProvider value={syncline}>` provides a database to the components below it. `value` can be `undefined`, for a signed-out user.

When `value` changes or the provider unmounts, it clears the cached queries of the previous database. The [Quick start](../../README.md#4-use-it-in-your-app) shows it in an app.

Mount one provider per database and `QueryClient`. When one of two unmounts, it clears the queries the other still shows, which then stop updating until their components render again.

### `useQuery(build)`

Runs a Drizzle query and keeps its result current. `build(db)` returns the query; the hook returns what TanStack Query's `useQuery` returns.

```ts
function useNotes() {
  return useQuery((db) => db.select().from(note));
}
```

The query runs again only when a table it reads changes. A query that reads only a virtual table, such as an FTS5 index, never runs again: join it to the synced table it indexes, or select from that table `WHERE rowid IN` the index's matches. A changed SQL text, parameter, or result field name, such as a captured variable, makes it a new query. Queries alike in all three share one cached result, so two that decode a column differently, as with `mapWith`, need different field names.

`build` runs again only when it is a different function from the last render, or the database changes. An inline arrow is a new function each render unless React Compiler compiles the component. A `build` that stays the same function while it reads a value that changes, such as a ref or `Date.now()`, does not see the change: capture the value in the arrow instead.

While its tables change faster than it runs, a query keeps its last result, or has none yet. It shows the newest rows once the changes pause.

The hook sets TanStack Query's `enabled`, `staleTime`, `networkMode`, `refetchOnMount`, `refetchOnWindowFocus`, `refetchOnReconnect`, `refetchInterval`, `retryOnMount`, and `persister` itself, so defaults for them in your `QueryClient` do not apply to it.

A query that fails runs again as the `retry` and `retryDelay` defaults of your `QueryClient` say, 3 times unless you set them, then shows its error. Writes run it again in the meantime without using up a retry, and the error never shows earlier than it would have without them. It can show a few seconds later when a retry was due while the run of a write was under way, much later when writes come about as fast as the query runs, and not at all when they come faster. Once it succeeded, or showed the error, the next write runs it with every retry again; so do the app coming back into focus, a remount, and `refetch()`. A query without rows shows no error while it retries.

If your app saves the `QueryClient`'s cache, leave out the queries whose key starts with `'syncline'`: have `shouldDehydrateQuery` return `false` for them, and what `defaultShouldDehydrateQuery` returns for the others. The rows are already in the local database, a restarted app never reads the saved copy, and it would keep a user's rows after they sign out.

### `SynclinePause`

`<SynclinePause paused={covered}>` pauses the `useQuery` hooks below it while `paused` is `true`, such as on a screen another screen covers. A paused query keeps its result. Writes do not run it or re-render it, unless an unpaused `useQuery` elsewhere runs the same query.

When `paused` turns `false`, each query whose tables changed while paused runs once. The others do not run. A query with no result yet runs once even while paused; if it fails, it runs again on each write to its tables. A query mounted while paused shows its cached result as it is until `paused` turns `false`. Inside a paused `SynclinePause`, every nested one is paused too. Changing `paused` does not re-render the hooks by itself. The result's `isEnabled` turns `false` only at the first write while paused, which re-renders a component that reads it, spreads the whole result, or reads nothing from it.

### `useSyncline()`

Returns the database the provider holds, for writes, `sync()`, and shared spaces. It throws when there is none.

```ts
function useAddNote() {
  const { write } = useSyncline();
  return (id: string, body: string) => write(async (tx) => tx.insert(note).values({ id, body }));
}
```

### `useSyncStatus()`

Returns the database's [`SyncStatus`](#syncstatus) and re-renders when it changes.

```ts
function useUnsynced() {
  const { pending } = useSyncStatus();
  return pending > 0;
}
```

## `syncline/expo/background`

Optional, iOS and Android only: lets the system wake the app to sync the private space while it is not in the foreground.

It needs `expo-background-task` and `expo-task-manager`, in the versions under [Requirements](limits.md#requirements). Add `expo-background-task` to `plugins` in `app.json`.

```ts
  defineBackgroundSync(async () => {
    const user = await session();
    if (!user) return undefined;
    return {
      name: 'app',
      schema: { note, request, requestResult },
      readOnly: [requestResult],
      url: 'https://api.example.com/sync',
      ...user,
    };
  });
```

| Export | Description |
|---|---|
| `defineBackgroundSync(options)` | Defines what a background run syncs. Call it at the top level of the app's entry module. `options` is a function returning the options of `openSyncline`, or a Promise of them. A run does nothing when it returns `undefined`, and fails when it throws or takes longer than 3 minutes. |
| `startBackgroundSync({ minimumInterval }?)` | Asks the operating system to wake the app to sync, at least `minimumInterval` minutes apart. Default and minimum: 15. |
| `stopBackgroundSync()` | Stops the background runs. |

Each run calls [`syncOnce`](#synconceoptions-settings).

## `syncline/metro`

### `withSyncline(config)`

Wraps your Metro configuration (`metro.config.js`) and returns the changed configuration, which bundles `.wasm` files as assets.

When Metro first starts, it downloads the web WebAssembly binary of the installed release. That needs access to GitHub, and it throws if the download fails or its checksum does not match. [Install](../../README.md#1-install) shows the file.

## `syncline/cloudflare`

### `SynclineSpace`

The Durable Object class of private spaces: one object per user. Extend it and call `super(ctx, env, schema, options?)` with the schema your app uses. A starting object creates the schema's tables and adds new columns. An option of another type, or outside the range given below, throws when the object starts. The [Quick start](../../README.md#3-set-up-the-cloud) shows a complete class.

| Option | Type | Description |
|---|---|---|
| `cloud` | `{ tableName: drizzleTable }` | Cloud-side definitions of synced tables, which can add cloud-only columns, and tables only the cloud has. See [Cloud tables](#cloud-tables). |
| `validation` | `Map<drizzleTable, StandardSchema>` | As on devices. The cloud checks uploaded writes and server writes with it; writes uploaded together are checked on their final rows (see [Held writes](errors.md#held-writes)). A schema must answer synchronously. |
| `readOnly` | `drizzleTable[]` | Synced tables only server writes change. Pass the same list on devices. See [Read-only tables](#read-only-tables). |
| `retired` | `string[]` | Tables and columns (`'table.column'`) removed from sync for good. Pass the same list on devices. A retired name can never be declared again. |
| `onEvent` | `(event: SynclineEvent) => void` | Called for cloud events, for logs and alerts. See [Events](errors.md#events). |

<details>
<summary>More options</summary>

| Option | Type | Description |
|---|---|---|
| `writeQuota` | `{ rate, burst }` | Rate limit on uploaded row changes: refills `rate` rows per second, up to `burst` rows, both positive finite numbers; another value throws when the object starts. No limit when left out. See [Upload quotas](limits.md#upload-quotas). |
| `dailyWrites` | `number` | Cap on the billed row writes of uploads per UTC day, a positive finite number; another value throws when the object starts. Uploads resume the next day. No cap when left out. See [Upload quotas](limits.md#upload-quotas). |
| `connections` | `number` | Most concurrent connections, a positive integer, default 32; another value throws when the object starts. Raise it for users with many devices. See [Connections](limits.md#connections). |
| `exporters` | `{ name: Exporter }` | Exporters copying the space into another database, such as [`d1Exporter`](#d1exporterdb-id--tables-). See [Exports](../guides/exports.md). |
| `exportDelay` | `number` | Milliseconds between a write and its export, default 60,000. A failed export retries after at least 1 second, doubling up to 1 hour. At least 0, and small enough that the time it runs at falls before 2262, or the object throws when it starts. |
| `exportBudget` | `number` | How long one alarm starts export calls, in milliseconds, default 600,000; a call still running at its end finishes, and the next alarm continues. A call that has not answered within this long, or by 14 minutes after the alarm started, fails that attempt and is retried with backoff. At most 780,000, so a chunk starting at its end still has a minute for its calls, or the object throws when it starts. |

</details>

- **Retired tables are dropped after 30 days**, counted from when the table was first retired, which leaves time to copy their rows out of storage. Rows of other tables that reference one through `REFERENCES` stay as they are. A retired column stays in storage, unused.
- **Retiring cannot be rolled back.** A release that still declares a retired name, such as the one before, throws in every space that recorded it as retired: roll forward instead. See [Upgrading](../guides/upgrading.md).
- **Don't override `alarm()` or call `setAlarm`.** Syncline manages the object's one alarm, which exports and your own schedules share.
- **The methods below are protected.** Call them from your own methods; they cannot be reached over RPC.

#### Cloud tables

- A cloud-side definition declares every column of the synced table with the same storage type and default, and the same primary key, with no `$onUpdate` on a key column. Otherwise the object throws when it starts, as it does when `cloud` lists a table twice, even one definition under two keys, or two tables whose names differ only by case.
- The foreign keys a cloud-side definition declares are not enforced, whatever they declare: deleting the row one references leaves its rows. Those of the synced table cascade.
- Key columns take the order `primaryKey()` lists them in, so list them as the schema does.
- Devices never receive cloud-only columns. A server write that changes only cloud-only columns still sends the row to devices again, so keep values that change often in a table only the cloud has.
- Give cloud-only columns the types `text()`, `integer()`, `real()`, or `blob()`. [Other declarations fail on existing tables](edge-cases.md#a-cloud-only-column-of-an-unusual-type-fails-on-existing-tables).
- Syncline creates cloud-only columns without `NOT NULL`, so `.notNull()` on one does not refuse a null.
- In the cloud, Syncline creates none of the indexes tables declare, synced tables included, only indexes on foreign key columns and those bucket rules need.

#### Read-only tables

- A read-only table must be in the schema and can reference only read-only tables: a cascading delete from a writable table would delete its rows. Otherwise the object throws when it starts.
- A device write that touches a read-only table is [held](errors.md#held-writes). An app that declares the table read-only never pushes one: its local write throws.
- To make an existing table read-only, first ship the app update that stops writing to it. Apps not yet updated get their writes to it held.

#### `mutate(write)`

A server write: runs `write(tx)` synchronously in one transaction. `write` must not be async: TypeScript reports one that returns a Promise, which also throws and rolls back, and any `tx` call after `write` returns throws.

```ts
  addNote(id: string, body: string) {
    this.mutate((tx) => tx.upsert(note, { id, body }));
  }
```

`tx` is a `Transaction`: `select`, plus `insert`, `upsert`, `update`, and `delete` by primary key. A write that breaks a rule, such as a [limit](limits.md#size), throws and rolls back.

- `insert` of a row that exists changes nothing.
- `upsert` of a row that exists changes it only when a column you give differs from what it holds, letter case included. Otherwise nothing changes: no version, no download, no export, and `$onUpdateFn` columns keep their values. SQLite compares numbers by value, so `1.0` in place of `1` counts as no change.
- `update`, and `upsert` given only the primary key, always change the row, so devices download it again. Give an `update` only the columns that change: the index entries of every column given are billed (see [Server writes](limits.md#server-writes)).

#### `truncate(options?)`

Truncates the space's history of changes now. On its own, the cloud trims history only past about 64 MiB or 1/4 of the data, whichever is greater ([Limits](limits.md#cloud-storage)).

- `truncate()` trims it to about 3/4 of that limit, as the cloud does once history passes it.
- `truncate({ toLatest: true })` deletes it up to the latest write. Call it once, right after the last write of a bulk import, while the history is short. Devices and exports that synced before the import then download or export everything again, so it costs least before devices first sync.

Options other than `{ toLatest?: boolean }` as a plain object, a misspelled name included, throw a `TypeError`.

- Devices that last synced before the history kept download everything again on their next sync, keeping their pending writes. Devices within it go on downloading only changes.
- Full downloads and exports that started before the history kept start over, finished exports included. Truncating to the latest write after every write can keep them from finishing.
- It bills about 1 row written per write it deletes. A write of more than about 1 MB of primary keys counts as several.
- It deletes everything in one go, committed with the writes made before it with no `await` in between: if the object resets, such as past the CPU limit, none of them is kept.
- Calling it inside a write, such as within `mutate`'s callback, throws an `Error`. Call it after the write returns.

#### `held(options?)` and `resubmit(client, id, changes?)`

`held({ limit?, after? })` returns the writes the cloud holds: `{ client, id, reason, version, at, changes }[]`.

- `changes` is what the device pushed, typed `unknown`: a faulty device can push something that is not a valid change.
- A page holds at most 100 entries by default, and fewer when their changes are large. For the next page, pass the `version` of the last entry as `after`, until a page comes back empty.

`resubmit(client, id, changes?)` runs a held write again. Pass `changes` to replace the original ones, or `[]` to discard the write. A `patch` giving a row the values it already holds changes nothing, so devices do not download it again. It throws when:

- the write is no longer held;
- the changes, given or original, cannot be read, such as text with lone surrogates or a value of another type than its column;
- the changes touch a read-only table;
- the changes name a row more than once;
- the changes touch a retired table or column. An upload drops such values, but a resubmit does not: pass `changes` without them.

[Held writes](errors.md#held-writes) describes the whole procedure.

#### `schedule(name, at)`, `unschedule(name)`, and `scheduled`

Timers of your own. `schedule(name, at)` makes the object call `scheduled(name)` no later than `at`, in epoch milliseconds, and `unschedule(name)` cancels it. Handle the calls by overriding `scheduled`: `protected override scheduled = (name) => …`.

- **Names** must not start with `syncline:` and must be well-formed text, without lone surrogates.
- **`at`** must be a number of at least 1 and at most 9,223,372,036,854 (in 2262, the latest alarm Cloudflare takes), or `schedule` throws. To run as soon as possible, pass `Date.now()`.
- **`scheduled(name)` can run more than once** for one `schedule`: if the object is reset during a run, it runs again. Make it safe to repeat.
- **An error it throws is reported, not retried.** See [Errors in your cloud code](errors.md#errors-in-your-cloud-code).
- **Give its requests to other services a timeout.** Timed work that falls due while it runs waits until it returns, such as exports, background steps, and retried live updates of a shared space.
- **A task that resets the object delays it.** See [A task that keeps resetting the object pauses for a day](edge-cases.md#a-task-that-keeps-resetting-the-object-pauses-for-a-day).

### `forward(request, namespace, verify)`

Answers sync requests for private spaces in your Worker's `fetch`. It takes the token from the request, passes it to `verify`, and forwards the request to the Durable Object named after the `space` that `verify` returns.

```ts
    if (pathname === '/sync')
      return forward(request, env.USER_SPACE, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { space: user.id, expiresAt: user.expiresAt };
      });
```

- **`namespace`** is the Durable Object namespace of your `SynclineSpace` class.
- **`verify(token)`** returns `{ space, expiresAt }` for a token you accept, with `expiresAt` in epoch milliseconds, or `undefined` to refuse it. A refused token, or one whose `expiresAt` has passed, is answered with 401. For JWTs, build it with [`jwtVerifier`](#jwtverifieroptions).
- **Refuse a token by returning `undefined`, not by throwing.** Catch what your token library throws for an expired or invalid token. Unless your `fetch` catches it, an error thrown from `verify` is answered with 500 instead of 401: the device's `downloadError` shows a 500, or on the web only a network error, and your Worker logs an uncaught error on every attempt.
- **It throws when `verify` returns a `space` or `expiresAt` it cannot carry**: a mistake in `verify`. `space` must be non-empty text without NUL, line breaks, a lone surrogate, or leading or trailing spaces and tabs, which the request header carrying it to the object cannot hold. `expiresAt` must be a positive finite number.
- **Web apps on any origin can sync through it.** It answers the browser's CORS preflight and lets any origin read its responses.

### `restoreSpace(namespace, name, at)`

Restores the private space `name` to the time `at`, in epoch milliseconds, within the last 30 days. Shared spaces cannot be restored. An empty `name`, or an `at` that is not a positive finite number, throws.

- **It rejects when the restore may not have applied**, such as after a lost connection, or when a restore staged by another call at the same time applied instead. Call it again until it resolves.
- **A call after a restore that did apply restores to `at` once more**, discarding the writes made since.
- **Exporters export again, with `reset`, only on the space's next write.** See [After a rebuild or restore](../guides/exports.md#after-a-rebuild-or-restore).

### `eraseSpace(namespace, name)`

Deletes everything the private space `name` stores in the cloud: its rows (including tables only the cloud has), its history, and the tasks it scheduled. Use it when a user deletes their account. An empty `name` throws. Don't delete the object's storage yourself with `ctx.storage.deleteAll()`: the running space goes on reading tables that are gone, failing every sync request until it restarts.

- **Refuse the user's tokens first.** While `verify` accepts a token, writes still waiting on that device upload again and recreate their rows. A JWT stays valid until it expires, so have `verify` refuse the user from a list of erased users, such as a D1 table, for as long as their tokens last.
- **Devices whose tokens are still accepted download everything again.** Their connections close, and the download removes the rows they hold.
- **Exporter destinations keep their rows** until the space is written again. Delete this space's rows there yourself, for D1 [fencing off late chunks](../guides/exports.md#after-a-rebuild-or-restore).
- **`restoreSpace` can bring it back for 30 days.** After that, the data is gone.
- **It rejects when the space may not be erased**, such as after a lost connection, or when a restore staged by a `restoreSpace` call at the same time applied instead. Call it again until it resolves.

### `d1Exporter(db, id, { tables })`

Returns an exporter copying the private space `id` names into the D1 database `db`. `tables` maps each exported synced table to its D1 table: `{ note: 'exported_note' }`. Pass it in `exporters`.

- **Create the D1 tables yourself.** Each has a `space` column and every synced column under its name, keyed by `space` and the synced primary key, with no `COLLATE` on the key columns. A synced column cannot be named `space`. `syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID` holds each space's position for its `tables`. Changing `tables` exports each space from scratch.
- **A synced column the D1 table lacks fails the export**, which retries until you add the column. A column that leaves sync is set to null.
- **Export a space into a D1 database with one `d1Exporter`**, and reach spaces with `getByName`. See [Export to D1](../guides/exports.md#export-to-d1).

### Shared spaces

Data the cloud writes for many users. The [shared spaces guide](../guides/shared-spaces.md) sets one up step by step.

#### `SharedDefinition`

`{ schema, rules, shards?, chunkRows? }`: what the entry Worker and the shared space both read.

```ts
export const shared = {
  schema: { document, revision, section },
  rules: {
    public: {
      document: { where: "status = 'published'" },
      revision: { where: "status = 'published'" },
      section: { where: "status = 'published'" },
    },
    admin: { document: {}, revision: {}, section: {} },
    team: { document: { by: ['team_id'] } },
    level: { document: { by: ['level'] } },
  },
} satisfies SharedDefinition;
```

| Field | Description |
|---|---|
| `schema` | The space's tables. |
| `rules` | Bucket rules: rule name → table name → `{ where?, by? }`; another key throws. See [Bucket rules](../guides/bucket-rules.md). |
| `shards` | Number of broadcast shards, default 16: a positive integer of at most 10,000, or `forwardShared` and the space throw. See [Shared spaces](limits.md#shared-spaces) before changing it. |
| `chunkRows` | Modified rows between the saved points new devices start from, a positive integer, default 1,000; another value throws when the object starts. |

- **`where`** is a static SQL predicate that reads columns of that table only. Write text in single quotes: double quotes may hold only column names, and names before a dot, such as the table's, or the space throws when it starts.
- **`by`** lists the bucket columns: synced columns of integer or text type, each once.
- **A row belongs to bucket `[ruleName, ...byValues]`** when it satisfies `where` and none of its bucket columns is null.
- **A rule needs a name and at least one table**, and its tables declare the same number of `by` columns, with the same types.

#### `SynclineSharedSpace`

The Durable Object class of a shared space. Extend it and call `super(ctx, env, { ...definition, broadcast, cloud?, validation?, onEvent?, retired? })`. An option of another type, or outside its range, throws when the object starts.

```ts
export class SharedSpace extends SynclineSharedSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { ...shared, cloud, broadcast: (bindings) => bindings.SHARED_BROADCAST });
  }
```

- **`broadcast`** is a function returning the broadcast namespace from `env`.
- **`cloud`, `validation`, `onEvent`, and `retired`** work as on `SynclineSpace`. A `where` in `rules` can read cloud-only columns too.
- **`mutate(write)` is the only way to write**, from your own methods. Here it returns a Promise: await it. `write` itself stays synchronous.
- **`schedule`, `unschedule`, and `scheduled`** work as on `SynclineSpace`, and its alarm is managed the same way.
- **Reach the object by name** (`getByName` or `idFromName`). Its broadcast shards are named after it, so an ID without a name (`idFromString`, `newUniqueId`) throws, and so does a name too long for its shard names. See [Shared spaces](limits.md#shared-spaces).

#### `SynclineBroadcast`

The Durable Object class of the broadcast shards, which hold the devices' live connections. Extend it and call `super(ctx, env, sharedNamespace, onEvent?)`. Without a namespace, or with an `onEvent` that is not a function, it throws when the object starts.

```ts
export class SharedBroadcast extends SynclineBroadcast<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, env.SHARED_SPACE);
  }
}
```

Don't override `alarm()` or call `setAlarm`: it closes expired connections from its alarm.

#### `SynclineSharedEntry`

The Worker entrypoint that answers downloads, with Workers Cache in front of it. Extend it and implement `shared()`, returning the shared space's namespace.

```ts
export class SharedEntry extends SynclineSharedEntry<Env> {
  protected shared() {
    return this.env.SHARED_SPACE;
  }
}
```

#### `forwardShared(request, route, verify)`

Answers sync requests for a shared space in your Worker's `fetch`.

```ts
    if (pathname === '/shared') {
      const route = { entry: ctx.exports.SharedEntry, broadcast: env.SHARED_BROADCAST, space: 'shared', definition: shared };
      return forwardShared(request, route, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { buckets: bucketsOf(user), expiresAt: user.expiresAt };
      });
    }
```

- **`route`** is `{ entry, broadcast, space, definition }`: your entrypoint, the broadcast namespace, the name of the shared space, and its `SharedDefinition`.
- **`verify(token)`** returns `{ buckets, expiresAt }` for a token you accept, or `undefined` to refuse it. A refused token, or one whose `expiresAt` has passed, is answered with 401. As with `forward`, refuse by returning `undefined`, not by throwing.
- **`entry` is `ctx.exports.<YourEntry>` itself.** Syncline calls it with the subscription as props, and an entry reached without props throws.
- **`buckets`** are the buckets the user reads: `[ruleName, ...params]`, with a string for a text column and a number for an integer column. Return the same buckets for every token of a user whose access has not changed: a device whose buckets lose one [downloads everything again](edge-cases.md#removing-buckets-downloads-everything-again).
- **It throws for a mistake in `verify`**: a bucket that breaks the rules, a bucket over 256 bytes, a subscription over 8,192 bytes encoded as JSON, or an `expiresAt` that is not a positive finite number.
- **Web apps on any origin can sync through it**, as with `forward`.

### Security

- Access ends when the token expires: each HTTP pull request calls `verify` and then carries up to 32 chunks (a shared space's under the subscription its token granted), making none after `expiresAt`, and an open connection keeps the space or subscription its token granted until `expiresAt`, so keep token lifetimes short where revoking access must take effect quickly.
- Shared space pull URLs carry bucket parameters and primary keys (in the cursor, and base64-encoded, not encrypted, in the landed subscription), so they appear wherever URLs are logged: use opaque IDs rather than emails or names as bucket parameters and as primary keys of shared tables.
- Syncline bounds the work of each pull but not how often a valid token pulls; one pull request downloads up to 32 chunks, and every chunk the cache does not answer reads billed rows: add a rate limiting rule on the sync route if tokens can fall into hostile hands.

### Types

`SynclineEvent` (an event `onEvent` receives; see [Events](errors.md#events)), `Transaction` (the `tx` of `mutate`), `Exporter` (`{ position(): Promise<string | undefined>; write({ from, next, reset, patch }): Promise<void> }`), `Identity` (`{ space, expiresAt }`), `SharedIdentity` (`{ buckets, expiresAt }`), `Bucket`, `BucketRules`, `Change` (one changed row of a write), `ValidationError`.

## `syncline/cloudflare/jwt`

### `jwtVerifier(options)`

Returns a function that checks a JWT, for the `verify` of `forward` and `forwardShared`. It needs `jose` 6.2 or later installed in your Worker.

```ts
export async function verifyToken(token: string, secret: string): Promise<User | undefined> {
  return jwtVerifier<Omit<User, 'expiresAt'>>({ secret })(token);
}
```

The function resolves to the token's claims plus `expiresAt`, its `exp` in epoch milliseconds, or to `undefined` to refuse the token. Map the claims to `{ space, expiresAt }` or `{ buckets, expiresAt }`.

| Option | Type | Description |
|---|---|---|
| `jwks` | `string \| URL` | URL of your identity provider's key set (JWKS), such as Auth0, Clerk, Firebase, or Supabase. |
| `secret` | `string` | The secret of HS256 tokens your own sign-in endpoint signs. Tokens in other algorithms are refused. Pass either `jwks` or a non-empty `secret`. |
| `issuer` | `string \| string[]` | The issuer a token must name. Required with `jwks`: a provider such as Firebase signs every project's tokens with one key set, and the issuer names yours, such as `https://securetoken.google.com/<projectId>`. With `secret`, not checked when left out. |
| `audience` | `string \| string[]` | The audience a token must name. Not checked when left out. Set it when your provider signs tokens for several APIs or apps under one issuer, as Auth0 and Google sign-in do: without it, a token issued to another of them is accepted. |

- **It throws when built** without a secret or a key set URL, with both, with `jwks` but no `issuer`, or with an option of another type.
- **It refuses a token without `exp`**, as well as one with a bad signature, one that has expired, or one naming another issuer or audience.
- **It allows no clock difference.** By the Worker's clock, a token is refused from its `exp` on, and before its `nbf` when it has one. A Worker clock behind the signer's therefore refuses a token with `nbf` for a moment, and the device retries. Leave `nbf` out of the tokens your own endpoint signs.
- **It rejects when the key set cannot be fetched.** An outage of your identity provider then answers 500, a server error in your Worker's logs, rather than 401, which reads as a bad token. Devices retry both.
- **With `jwks`, create it once, outside `fetch`,** so requests share its cached key set. The key set is fetched again after 10 minutes, and at most every 30 seconds for a token signed with a key it does not hold.
- **A token without `kid` is refused** when several keys of the key set match it.
- **The type parameter types the claims you expect.** They are not checked at run time.
- **It cannot revoke a token before it expires.** To refuse a user early, such as before [`eraseSpace`](#erasespacenamespace-name), check a list of refused users in `verify` after it. This refuses new requests and connections, not those already open ([Security](#security)).
