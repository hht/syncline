# FAQ

English | [简体中文](zh-CN/faq.md)

## Using Syncline

### Does the app work offline?

Yes. Reads and writes go to the local database. Writes upload when the device is back online.

### Does it sync as soon as the network is back?

Not always at once. After a connection drops, the device retries at random times, waiting longer after each failure up to a cap. See [Timing](limits.md#timing).

To reconnect at once, call `reconnect()` when your network listener reports that the device went from offline to online, such as `addNetworkStateListener` from `expo-network`. Call it only on that change: `reconnect()` also drops a working connection. It reconnects only the space you call it on, so call it on each open shared space too.

### What happens when two devices edit the same row?

The cloud applies writes column by column, in the order they arrive. If both devices change the same column, the later write wins. Changes to different columns are both kept.

A deleted row stays deleted: a change another device makes to it before hearing of the deletion is dropped, without an error.

To keep columns whose values only make sense together from mixing, list them as a group in [`atomic`](api.md#opensynclineoptions): a device write changing any of them uploads them all, and the later write wins for the whole group.

### How do I know sync has finished?

Call `await syncline.sync()`. It resolves once the device is up to date and the cloud has confirmed every local write.

For a live indicator, read `status()` or subscribe with `onStatus`. `status().pending` is the number of writes not yet confirmed.

### How do I sign a user out?

Upload the user's writes first, then close the database:

1. Stop making writes.
2. Call `await syncline.sync()`. If it rejects, `status().pending` is the number of writes not uploaded yet.
3. Call `await syncline.close()` and pass `undefined` to `SynclineProvider`. On iOS and Android, also call `stopBackgroundSync()`.

Opening the database for the next `userID` then clears this user's private data and local-only tables, keeping shared spaces. If writes are still pending, it fails with `PendingWritesError` and clears nothing. `delete()` removes the database at once, including writes not uploaded yet, without an error.

### How do I delete a user's account?

1. On the device, call `delete()` to remove the local database.
2. In your Worker, make `verify` refuse the user's tokens, then call `eraseSpace` for the user's space.
3. Delete the user's rows from your exporter destinations and shared spaces yourself. For D1, see [Exports](../guides/exports.md#after-a-rebuild-or-restore).

See [`eraseSpace`](api.md#erasespacenamespace-name).

### How do I change my schema?

Deploy the cloud first, then ship the app.

- **Add a table or column:** declare it on both sides. Devices download that table again.
- **Remove a table or column:** list it in `retired` on both sides. Never reuse a retired name. If the app ships first, the cloud holds the rows it inserts without a column the cloud still declares `notNull` with no default.

Apps that have not updated keep syncing after you add tables or columns. After you retire one they still use, they stop with `updateNeeded` until they update.

Rolling the cloud back to a release that still declares a retired name counts as reusing it: every space that recorded the name as retired throws when it starts.

### How do I share data between users?

Use a shared space. The cloud writes the data, and each device downloads the parts its token allows. See the [shared spaces guide](../guides/shared-spaces.md), and `openShared()` in the [API](api.md).

### Can the app sync in the background?

Yes, on iOS and Android. Use `defineBackgroundSync` and `startBackgroundSync` from `syncline/expo/background`.

On iOS, while writes are pending, the app also keeps running for a while after the user leaves it, so they can finish uploading. iOS decides how long. A write still waiting out its `uploadDelay` when that time ends uploads the next time the app runs.

### Can I use Expo Go?

No. Syncline needs a [development build](https://docs.expo.dev/develop/development-builds/introduction/).

### How do I connect to `wrangler dev`?

Pass `allowCleartext: true` to `openSyncline`, and use the addresses in [Use it in your app](../../README.md#4-use-it-in-your-app). Use `https://` everywhere else.

## Errors

See [Errors](errors.md) for what each error means and how to handle it.
