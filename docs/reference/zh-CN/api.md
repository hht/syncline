<!-- Translated from docs/reference/api.md; update both in the same commit. -->

# API

[English](../api.md) | 简体中文

按包入口列出全部导出。

| 入口 | 运行在 | 导出 |
|---|---|---|
| [`syncline/expo`](#synclineexpo) | 应用 | `openSyncline`、`syncOnce` |
| [`syncline/react`](#synclinereact) | 应用 | `SynclineProvider`、`useQuery`、`SynclinePause`、`useSyncline`、`useSyncStatus` |
| [`syncline/expo/background`](#synclineexpobackground) | 应用，iOS 和 Android | `defineBackgroundSync`、`startBackgroundSync`、`stopBackgroundSync` |
| [`syncline/metro`](#synclinemetro) | 你的 Metro 配置 | `withSyncline` |
| [`syncline/cloudflare`](#synclinecloudflare) | 你的 Worker | `SynclineSpace`、`forward`、`restoreSpace`、`eraseSpace`、`d1Exporter`，以及[共享空间](#共享空间)的导出 |
| [`syncline/cloudflare/jwt`](#synclinecloudflarejwt) | 你的 Worker | `jwtVerifier` |

大多数应用只需要应用里的 `openSyncline`、`SynclineProvider`、`useQuery` 和 `useSyncline`，加上云端的 `SynclineSpace` 和 `forward`。从[快速上手](../../../README.zh-CN.md#快速上手)开始，设计表之前先读[限制](limits.md)。

本页代码取自 [`examples/`](../../../examples) 下的示例。

## `syncline/expo`

iOS、Android 和 Web 共用这个入口和它的选项。在 iOS 和 Android 上，数据库和同步运行在原生模块里；在 Web 上，它们运行在 Syncline 自带的 Web Worker 里。

### `openSyncline(options)`

打开本地数据库（首次使用时创建），并开始同步已登录用户的私有空间。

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

它立即返回一个 [`Syncline`](#syncline)，在后台打开数据库。依赖它之前先 await `waitForReady()`。

| 选项 | 类型 | 说明 |
|---|---|---|
| `name` | `string` | 数据库名：非空文本，不能含 `/`、`\`、NUL 或孤立代理。文件是 `<name>.db`。每个应用用一个数据库。 |
| `userID` | `string` | 已登录用户的 ID，非空字符串。只有一个用户的应用传一个常量。见[切换用户](#切换用户)。 |
| `schema` | `{ tableName: drizzleTable }` | 同步表。打开时创建这些表并添加新列。[表结构](limits.md#表结构)列出表能声明什么。首次声明时已有数据的表，比如从 `localOnly` 移过来的表，会被清空并重新下载：见[表进出同步](edge-cases.md#表进出同步)。 |
| `url` | `string` | 私有空间同步路由的地址：`https://`，不带查询参数或 `#`。设备连接它，也从它下载。 |
| `token` | `() => Promise<string>` | 返回用户的 token。见 [Token](#token)。 |

<details>
<summary>更多选项</summary>

| 选项 | 类型 | 说明 |
|---|---|---|
| `localOnly` | `{ tableName: drizzleTable }` | 只保存在这台设备上、从不同步的表。把表移入或移出这个列表可能清空它的行：见[表进出同步](edge-cases.md#表进出同步)。 |
| `validation` | `Map<drizzleTable, StandardSchema>` | 每张表一个 schema，每次写入都会检查。键不是表，或者与 `schema` 或 `localOnly` 中同名的表不是同一个对象时，会抛错；其他名字的表会被忽略。它必须同步给出结果：返回 Promise 的 schema 会让写入失败；`issues` 有值但不是数组，或 issue 的 `message` 不是文本，或 `path` 不是由文本、有限数、symbol 或装着其中之一的 `{ key }` 组成的数组，也会让写入失败。 |
| `readOnly` | `drizzleTable[]` | 只有云端写入的同步表。本地写入这些表会抛错并回滚。每张都必须在 `schema` 中，而且只能引用只读表，否则 `openSyncline` 抛错。在云端传同一个列表。 |
| `atomic` | `drizzleColumn[][]` | 值必须放在一起才有意义的列组。写入改了组里任意一列，就上传整组，所以多台设备并发写同一组时，结果整组来自同一次写入，不会混合几次写入的列。每组至少两列，来自 `schema` 中同一张非只读表，不含主键列，每列最多属于一组，否则 `openSyncline` 抛错。在所有设备都运行声明了这个组的版本之前，它仍可能混合：见[边界情况](edge-cases.md#atomic-里的组要等所有设备都声明后才生效)。 |
| `retired` | `string[]` | 永久移出同步的表和列（`'table.column'`）。打开时删除已退役的列（你自己的东西引用的列会[保留](edge-cases.md#你自己的视图触发器索引或约束引用的已退役列会保留)），以及某个空间上次打开时声明过的已退役的表：见[表进出同步](edge-cases.md#表进出同步)。在云端传同一个列表。已退役的名字永远不能再声明，无论在哪个列表里，还是用于你自己的表：请换个新名字。见[怎么修改表结构？](faq.md#怎么修改表结构) |
| `discardPending` | `boolean` | `userID` 改变时丢弃上一个用户待上传的写入。见[切换用户](#切换用户)。 |
| `allowCleartext` | `boolean` | 私有空间和共享空间接受 `http://` 地址。token 和行以明文传输：只在本地开发时使用，比如连接 `wrangler dev`。 |
| `checksumRowsPerDay` | `number` | [数据校验](limits.md#数据校验)每天最多校验的行数，默认 1,000,000。云端会读取这些行，读取计费。 |
| `uploadDelay` | `number` | 一次写入等待多少毫秒后再上传，期间的写入会一起上传，通常[按一次写入计费](limits.md#需要知道的事)。之后的写入不会延长等待，`sync()` 和 `resync()` 会立即上传。其他设备最多晚这么久看到写入，应用被挂起时还会更晚。必须是不超过 2147483647 的正整数，否则 `openSyncline` 会抛错。 |

</details>

- **两种失败方式。** 只看选项就能发现的问题，`openSyncline` 直接抛错：类型不对或超出范围的选项、空的 `userID`，或者违反规则的表声明，比如不支持的列类型。只有数据库打开后才显现的问题，比如某列类型被改了，则让 `waitForReady()` 被拒绝。[表结构](limits.md#表结构)写明每条规则以哪种方式失败，[`waitForReady()` 被拒绝](errors.md#waitforready-被拒绝)列出其他原因。
- **iOS 和 Android：每个名字只能打开一个实例。** 打开一个已在前台打开的名字会抛错。先调用 `close()`。
- **Web：每个标签页一个数据库，每个站点一个标签页。** 打开一个数据库会关闭这个标签页已打开的那个，不论名字；之后对已关闭的那个调用会以 `Local database is closed` 失败，它的 `status()` 停在最后的值。第二个标签页[无法打开数据库](errors.md#web-应用只能在一个标签页里用)。

#### 切换用户

以与上次不同的 `userID` 打开，会清除上一个用户的私有数据和仅本地表。共享空间保留。

如果上一个用户仍有写入等待上传，打开会以 [`PendingWritesError`](errors.md#打开数据库时出现-pendingwriteserror) 失败，什么都不清除。所以在用户退出登录之前把它们上传：

```ts
  if (syncline.status().pending > 0) await syncline.sync();
  await syncline.close();
```

`close()` 本身不上传任何写入；打开后第一次状态到达之前，`status().pending` 读到的是 `0`。完整步骤见[怎么让用户退出登录？](faq.md#怎么让用户退出登录)。

只要 `token` 返回的是数据库所属用户的 token，写入就永远不会从一个用户转到另一个用户，所以要在用户登录之后再打开数据库。

每个用户有一个私有空间：你的云端 `verify` 为该用户的 token 返回的 `space`。如果云端报告的空间不是这个数据库第一次同步的那个，同步停止，并出现 [`AccountMismatchError`](errors.md#downloaderror-中出现-accountmismatcherror)。

#### Token

Syncline 在每次连接尝试前调用 `token`，除每次尝试的第一个下载请求外，每发起一次下载请求之前也会调用；发起过下载请求的尝试在连接前还会再调用一次。如果获取 token 很慢，请缓存它。

- **临近过期时返回新的 token。** 设备会在 token 过期前 1 到 4 分钟之间重新连接并再次调用 `token`。返回时剩余 4 分钟以内的 token [不会提前续期](edge-cases.md#快过期的-token-不会提前续期)。
- **返回请求头能原样携带的文本。** token 必须非空，只含 0x20 到 0x7E 的 ASCII 字符（字母、数字、标点和空格），并且不以空格开头或结尾。JWT 符合要求。从文件或响应中读出、末尾可能带换行的 token 要先去掉首尾空白。
- **失败会重试。** 如果 `token` 抛错、解析为不符合上述要求的值（如 `undefined`、`null` 或以换行结尾的文本），或者超过 30 秒，就会设置 `downloadError`，设备按退避重试。错误说明规则，不显示 token。
- **退出登录时调用 `close()`。** 不要从 `token` 抛错：设备会一直重试。
- **只返回数据库所属 `userID` 的 token。** 首次同步之前，云端对另一个用户 token 的应答会把那个用户的空间记为这个数据库的空间，等待上传的写入也会传到那里。

<details>
<summary>Firebase Authentication</summary>

在 iOS 上，以及 Web 上使用 Firebase JS SDK 13.2.0 或更高版本时，`getIdToken()` 会一直返回缓存的 token，直到离过期不足 5 分钟。更早的 JS SDK 版本只在最后 30 秒内刷新，而 `@react-native-firebase` 27.1.1 在 Web 上用的是 JS SDK 13.1.0。Firebase 没有说明 Android 何时刷新。

要在所有平台上拿到新的 token，在 token 5 分钟内过期时调用 `getIdToken(true)`。

</details>

### `Syncline`

`openSyncline` 返回的对象。

| 成员 | 说明 |
|---|---|
| `name` | 数据库名。 |
| `db` | 用于读取的 Drizzle 数据库。它不能写入：请用 `write`。原始 SQL 按数组读取行，用 `db.values(query)` 或 `db.all(query, 'arrays')`；按对象读取行会抛错，关系查询 `db.query` 不可用。`tx` 也一样。 |
| [`write(body)`](#writebody) | 在事务中执行一次本地写入。 |
| `onChange(listener)` | 同步表或仅本地表改变后，以这些表的名字（`ReadonlySet<string>`）调用 `listener`；打开共享空间时新建或改动了它的任何一张表，也会以它全部表的名字调用。返回一个移除该监听器的函数。你的触发器写的表有[例外](limits.md#需要知道的事)。 |
| `tablesOf(sql)` | 不执行查询，解析为它读取的表名。 |
| [`waitForReady()`](#waitforready) | 数据库打开后解析。 |
| `status()` | 当前的 [`SyncStatus`](#syncstatus)。 |
| `onStatus(listener)` | 状态每次变化时以它调用 `listener`。返回一个移除该监听器的函数。 |
| [`sync(options?)`](#syncoptions) | 立即同步，等到追上为止。 |
| [`resync(options?)`](#resyncoptions) | 从头重新下载同步表。 |
| `reconnect()` | 立即重新连接并再次调用 `token`。用户凭据变化时调用，比如在 Firebase 的 `onIdTokenChanged` 中。 |
| `onHeld(listener)` | 以云端拒绝执行的写入调用 `listener`：`{ reason, changes }[]`，其中 `reason` 最多 1,000 个字符。返回一个移除该监听器的函数。见[写入出现后又消失了](errors.md#写入出现后又消失了)。 |
| [`openShared(name, options)`](#opensharedname-options) | 在同一个数据库中打开一个只读的共享空间。 |
| `close()` | 停止同步并关闭数据库。 |
| `delete()` | 关闭数据库并删除它的文件，包括尚未上传的写入。 |

#### `waitForReady()`

数据库打开、私有空间开始同步后解析。它不等网络。

它以数据库无法打开的原因被拒绝，`downloadError` 也会显示这个原因。见 [`waitForReady()` 被拒绝](errors.md#waitforready-被拒绝)。

#### `write(body)`

在一个本地事务中运行 `body(tx)`，并解析为 `body` 的返回值。`tx` 是一个可读可写的 Drizzle 数据库。

```ts
  await syncline.write(async (tx) => {
    const [existing] = await tx.select().from(note).where(eq(note.id, id));
    if (!existing) await tx.insert(note).values({ id, body });
  });
```

- **在 `body` 中只 await `tx`。** `body` 结束之前，其他所有读写和来自云端的每个改动都要等待。await 一个 `db` 查询或另一个 `write` 的 `body` 永远不会结束。排在一次写入之后等了 5 秒的操作都会在控制台输出警告，所以让 `body` 保持简短。
- **`body` 结束后才发出的 `tx` 调用会被拒绝**，比如放在 `setTimeout` 里的调用：它会抛错说本地写入已经结束，什么都不保存。
- **失败的写入什么都不保存。** 如果 `body` 抛错或写入违反规则，事务回滚，`write` 被拒绝。见[写入抛错](errors.md#写入抛错)。

#### `sync(options?)`

立即同步。设备追上进度、云端确认了每条本地写入后解析；如果已经如此，立即解析。

```ts
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Sync timed out')), timeout);
  await syncline.sync({ signal: controller.signal }).finally(() => clearTimeout(timer));
```

- **`options.signal`** 是一个 `AbortSignal`：中止它会让这次调用以 `signal.reason` 被拒绝。在调用发起前中止，包括数据库还在连接时，会直接拒绝，不发起这次调用。之后再中止只是不再等待：调用仍会执行，在它结束前，写入会立即上传，不等 `uploadDelay`。
- **它不等网络。** 离线时，它立即发起一次连接尝试，尝试失败时被拒绝。
- **它以状态中显示的错误被拒绝**，即 `downloadError` 或 `uploadError`。其中只有 `PendingWritesError` 和 `AccountMismatchError` 可以用 `instanceof` 判断。
- **`AccountMismatchError` 让同步停止后**，之后的调用以 `sync has not started` 被拒绝。
- **云端以 [1007](errors.md#uploaderror-显示关闭码-1007) 拒绝上传之后**，它会立即被拒绝，直到应用重启或调用 `resync()`。

#### `resync(options?)`

从头重新下载同步表，替换本地副本。在本地数据损坏时使用。下载落地之前，原有的行保持可见。

- **`options.signal`** 与 `sync` 中的相同。
- **待上传的写入会保留**，下载之后照常上传。
- **`options.discardPending: true` 会把它们也丢弃。** 在云端一直以 [1007](errors.md#uploaderror-显示关闭码-1007) 拒绝上传时使用。调用时还开着的写入，提交后也会被丢弃。
- **被丢弃的写入可能已经在云端。** 如果云端执行了它而设备没收到确认，下载会把它的改动带回来。
- **丢弃可能失败。** 如果某条待上传的写入无法撤销，同步表会[改为被清空](edge-cases.md#丢弃待上传的写入可能清空同步表)。

#### `openShared(name, options)`

在同一个数据库中打开一个共享空间。设备只读取共享空间；像查询其他表一样通过 `db` 查询它的表。

```ts
  const shared = syncline.openShared('shared', {
    schema: { document, revision, section },
    url: 'https://api.example.com/shared',
    userID,
  });
```

| 参数 | 类型 | 说明 |
|---|---|---|
| `name` | `string` | 空间在本地的名字，非空。每个共享空间需要自己的名字。 |
| `options.schema` | `{ tableName: drizzleTable }` | 空间的表。一张表只属于一个空间：私有空间、仅本地表和其他共享空间都不能使用它的名字。 |
| `options.url` | `string` | 你传给 `forwardShared` 的路由的地址，规则与 `openSyncline` 的 `url` 相同。 |
| `options.token` | `() => Promise<string>` | 可选；默认使用私有空间的 `token`。云端根据 token 决定设备能看到哪些行。 |
| `options.userID` | `string` | 可选。已登录的用户。与上次不同时，上一个用户看到的行会在之后的任何查询运行之前被清除。不传时，什么都不清除：只有[每个用户得到的桶都相同](../../guides/zh-CN/shared-spaces.md#所有用户都读的数据)时才不传。 |

它返回一个 `SharedSpace`，有自己的 `name`、`waitForReady`、`status`、`onStatus`、`sync`、`resync` 和 `reconnect`，用法与 `Syncline` 上的相同。共享空间没有待上传的写入，所以它的 `resync` 忽略 `discardPending`。

- **再次调用会返回已打开的空间**，前提是 `name`、`url` 和 `userID` 相同；另传的 `token` 或 `schema` 会被忽略。`url` 或 `userID` 不同会抛错。
- **它会抛错**：`name`、`url` 或 `userID` 为空或含孤立代理时、参数类型不对时，以及遇到 `openSyncline` 会抛错的声明时。
- **它的 `waitForReady()` 被拒绝**：声明被拒绝（表名已被另一个空间使用，或用了已退役的名字）、数据库打开失败，或 `url` 无效时。
- **它的表在后台创建。** 如果创建失败，比如某列类型被改了，`waitForReady()` 仍会解析。失败显示在该空间的 `downloadError` 中，同时它会重试。
- **每个空间各自重新连接。** `syncline.reconnect()` 只重新连接私有空间。见[权限变化时](../../guides/zh-CN/shared-spaces.md#权限变化时)。
- **很少遇到：** 切换用户会清除这些行，[即使空间随后打开失败](edge-cases.md#切换用户会清空共享空间即使它随后打开失败)；进入或离开空间的表会被[清空](edge-cases.md#表进出同步)。

### `SyncStatus`

`status()` 返回、`onStatus` 传入的值：每次变化都是一个新对象。

| 字段 | 说明 |
|---|---|
| `connected` | 已连接并追上进度、正在接收实时改动时为 `true`。 |
| `connecting` | 已启动但尚未连上时为 `true`：正在获取 token、下载或等待重试。因应用更新而暂停，或被 `AccountMismatchError` 停止时为 `false`。 |
| `downloading` | 下载进行中时为 `true`。 |
| `downloadProgress` | 从一次下载的第二块开始为 `{ downloaded, total }`；其他时候为 `undefined`。 |
| `pending` | 云端尚未确认的本地写入数。打开后第一次状态通过 `onStatus` 到达之前为 `0`。 |
| `hasSynced` | 这个空间同步过一次后为 `true`，重启后保持。打开后第一次状态通过 `onStatus` 到达之前为 `false`。 |
| `downloadError` | `Error \| undefined`：获取 token、下载、连接或打开失败的原因。下一块数据下载完成或追上进度后清除。 |
| `uploadError` | `Error \| undefined`：云端执行失败或拒绝已上传写入的原因。之后的写入得到确认时清除。 |
| `updateNeeded` | 云端比应用新，或应用使用了云端已退役的表或列时为 `true`。同步暂停，直到应用更新。重新打开数据库或调用 `resync()` 会再试一次，情况未变时它会再次变为 `true`。 |

### `syncOnce(options, settings?)`

仅限 iOS 和 Android。同步私有空间一次：连接、上传待上传的写入、下载到最新版本，然后解析。它用于系统在后台唤醒应用时给出的几十秒。大多数应用使用会调用它的 [`syncline/expo/background`](#synclineexpobackground)。

- **`options`** 与 `openSyncline` 的相同；`discardPending` 被忽略。**`settings.signal`** 中止这一轮。
- **如果这个进程已打开数据库**，它使用那个实例，并保持打开。否则它打开数据库、同步，再关闭，不留下连接。
- **如果用户在此期间打开了应用**，`openSyncline` 会关闭后台实例并打开自己的实例。`syncOnce` 随即解析，不完成这一轮，此后由前台实例同步。
- **它被拒绝**：`signal` 中止时、同步失败时，以及 `openSyncline` 会抛错的情况。上一个用户有待上传的写入时，它以 `PendingWritesError` 被拒绝。它打开的数据库会被关闭。
- **iOS 收回后台时间时可能立即挂起应用**，所以不保证关闭数据库能完成。
- **不同步共享空间。**

### 错误类

导出了三个错误类，所以可以对它们用 `instanceof`。

| 类 | 何时 | 字段 |
|---|---|---|
| `ValidationError` | 写入的行违反了列声明或你的 `validation` schema，或它的主键或整行太大。见[写入抛错](errors.md#写入抛错)。 | `table`；`issues`，每项含字段的 `path`（整行时为空）和一条 `message` |
| `PendingWritesError` | 上一个用户有待上传的写入时，为另一个用户打开数据库。见[打开数据库时出现 `PendingWritesError`](errors.md#打开数据库时出现-pendingwriteserror)。 | `userID`，上一个用户；`count`，其待上传的写入数 |
| `AccountMismatchError` | 云端报告的空间不是这个数据库第一次同步的那个。同步停止，不上传。见 [`downloadError` 中出现 `AccountMismatchError`](errors.md#downloaderror-中出现-accountmismatcherror)。 | `stored` 和 `cloud`，两个空间 |

### 类型

`Database`（`db` 和 `tx` 的 Drizzle 数据库）、`Schema`、`OpenOptions`（`openSyncline` 的选项）、`Syncline`、`SharedSpace`（`openShared` 的返回值）、`Held`（`onHeld` 传入的数组中的一项）、`SyncStatus`。

## `syncline/react`

在 TanStack Query 的 `QueryClientProvider` 内使用这些。

### `SynclineProvider`

`<SynclineProvider value={syncline}>` 向它下面的组件提供数据库。`value` 可以是 `undefined`，表示用户未登录。

`value` 改变或 provider 卸载时，它会清除上一个数据库的缓存查询。[快速上手](../../../README.zh-CN.md#4-在应用中使用)展示了它在应用中的用法。

每个数据库在一个 `QueryClient` 上只挂一个 provider。挂了两个时，卸载其中一个会清除另一个仍在显示的查询，它们会停止更新，直到所在的组件重新渲染。

### `useQuery(build)`

执行一个 Drizzle 查询，并让结果保持最新。`build(db)` 返回查询；这个 hook 返回 TanStack Query 的 `useQuery` 的返回值。

```ts
function useNotes() {
  return useQuery((db) => db.select().from(note));
}
```

只有它读取的表改变时，查询才会重新执行。只读虚拟表（比如 FTS5 索引）的查询永远不会重新执行：把它和它索引的同步表连接起来，或者从那张同步表里用 `WHERE rowid IN` 选出索引匹配的行。SQL 文本、参数或结果字段名改变（比如捕获的变量）就是一个新的查询。三者都相同的查询共用一份缓存结果，所以对同一列解码方式不同的两个查询（比如用了 `mapWith`）要用不同的字段名。

只有 `build` 和上次渲染时不是同一个函数，或者数据库换了，它才会重新执行。内联箭头函数每次渲染都是新函数，除非组件经过 React Compiler 编译。如果 `build` 一直是同一个函数，却读取一个会变的值（比如 ref 或 `Date.now()`），它看不到这个变化：改为在箭头函数里捕获这个值。

它读的表改动得比它执行得还快时，查询保持上一次的结果，还没有结果的就一直没有。改动停下后，它会显示最新的行。

这个 hook 自己设置 TanStack Query 的 `enabled`、`staleTime`、`networkMode`、`refetchOnMount`、`refetchOnWindowFocus`、`refetchOnReconnect`、`refetchInterval`、`retryOnMount` 和 `persister`，所以 `QueryClient` 里它们的默认值对它不起作用。

查询失败后会按 `QueryClient` 默认值里的 `retry` 和 `retryDelay` 重新执行，不设置时重试 3 次，之后给出错误。这期间写入会让它重新执行，但不用掉重试次数，也不会让错误比没有写入时更早出现。如果该重试时正在执行写入触发的那一次，错误可能晚几秒出现；写入和查询执行得差不多快时会晚很多，写入更快时则一直不出现。执行成功或给出错误之后，下一次写入会让它重新执行，并重新拥有全部重试次数；应用重新获得焦点、组件重新挂载和 `refetch()` 也一样。没有数据的查询在重试期间不显示错误。

如果应用会保存 `QueryClient` 的缓存，要排除键以 `'syncline'` 开头的查询：让 `shouldDehydrateQuery` 对它们返回 `false`，对其他查询返回 `defaultShouldDehydrateQuery` 的结果。这些行已经在本地数据库里，重启后的应用也不会读取保存的那份，而且用户退出登录后它还会留着该用户的行。

### `SynclinePause`

`<SynclinePause paused={covered}>` 在 `paused` 为 `true` 时暂停它下面的 `useQuery`，比如被另一个页面盖住的页面。暂停的查询保留它的结果。写入不会让它重新执行，也不会让它重新渲染，除非别处有未暂停的 `useQuery` 执行同一个查询。

`paused` 变回 `false` 时，它读的表在暂停期间改动过的查询各执行一次，其余的不执行。还没有结果的查询即使在暂停中也会执行一次；如果失败，它读的表每次写入都会让它再执行。在暂停中挂载的查询按原样显示缓存的结果，直到 `paused` 变回 `false`。在暂停的 `SynclinePause` 里面，嵌套的每一个都处于暂停。切换 `paused` 本身不会让这些 hook 重新渲染。结果里的 `isEnabled` 要到暂停中的第一次写入才变成 `false`，读取它、展开整个结果、或完全不读结果的组件这时会重新渲染一次。

### `useSyncline()`

返回 provider 持有的数据库，用于写入、`sync()` 和共享空间。没有数据库时抛错。

```ts
function useAddNote() {
  const { write } = useSyncline();
  return (id: string, body: string) => write(async (tx) => tx.insert(note).values({ id, body }));
}
```

### `useSyncStatus()`

返回数据库的 [`SyncStatus`](#syncstatus)，并在它改变时重新渲染。

```ts
function useUnsynced() {
  const { pending } = useSyncStatus();
  return pending > 0;
}
```

## `syncline/expo/background`

可选，仅限 iOS 和 Android：让系统在应用不在前台时唤醒它，同步私有空间。

它需要 `expo-background-task` 和 `expo-task-manager`，版本见[运行要求](limits.md#运行要求)。把 `expo-background-task` 加到 `app.json` 的 `plugins` 中。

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

| 导出 | 说明 |
|---|---|
| `defineBackgroundSync(options)` | 定义一次后台运行同步什么。在应用入口模块的顶层调用它。`options` 是一个返回 `openSyncline` 选项或其 Promise 的函数。它返回 `undefined` 时，这次运行什么都不做；它抛错或超过 3 分钟没有结果时，这次运行失败。 |
| `startBackgroundSync({ minimumInterval }?)` | 请操作系统唤醒应用来同步，间隔至少 `minimumInterval` 分钟。默认值和最小值：15。 |
| `stopBackgroundSync()` | 停止后台运行。 |

每次运行都调用 [`syncOnce`](#synconceoptions-settings)。

## `syncline/metro`

### `withSyncline(config)`

包装你的 Metro 配置（`metro.config.js`），返回修改后的配置，它把 `.wasm` 文件作为资源打包。

Metro 第一次启动时，会下载已安装版本的 Web WebAssembly 二进制文件。这需要能访问 GitHub；下载失败或校验和不匹配时它会抛错。[安装](../../../README.zh-CN.md#1-安装)中给出了这个文件。

## `syncline/cloudflare`

### `SynclineSpace`

私有空间的 Durable Object 类：每个用户一个对象。继承它，并以你的应用使用的 schema 调用 `super(ctx, env, schema, options?)`。对象启动时创建 schema 中的表并添加新列。选项类型不对或超出下面给出的范围时，对象启动时抛错。[快速上手](../../../README.zh-CN.md#3-配置云端)给出了一个完整的类。

| 选项 | 类型 | 说明 |
|---|---|---|
| `cloud` | `{ tableName: drizzleTable }` | 同步表在云端的定义，可以添加只在云端的列，以及只有云端才有的表。见[云端表](#云端表)。 |
| `validation` | `Map<drizzleTable, StandardSchema>` | 与设备上相同。云端用它检查上传的写入和服务端写入；一起上传的写入按最终的行检查（见[被暂扣的写入](errors.md#被暂扣的写入)）。schema 必须同步给出结果。 |
| `readOnly` | `drizzleTable[]` | 只有服务端写入才能改变的同步表。在设备上传同一个列表。见[只读表](#只读表)。 |
| `retired` | `string[]` | 永久移出同步的表和列（`'table.column'`）。在设备上传同一个列表。已退役的名字永远不能再声明。 |
| `onEvent` | `(event: SynclineEvent) => void` | 云端事件发生时调用，用于日志和告警。见[事件](errors.md#事件)。 |

<details>
<summary>更多选项</summary>

| 选项 | 类型 | 说明 |
|---|---|---|
| `writeQuota` | `{ rate, burst }` | 上传的行改动的速率限制：每秒补充 `rate` 行，最多 `burst` 行，两者都必须是有限正数，其他值会让对象启动时抛错。不传时不限。见[上传配额](limits.md#上传配额)。 |
| `dailyWrites` | `number` | 每个 UTC 日上传产生的计费行写入上限，必须是有限正数，其他值会让对象启动时抛错。第二天恢复上传。不传时不限。见[上传配额](limits.md#上传配额)。 |
| `connections` | `number` | 最大并发连接数，正整数，默认 32；其他值会让对象启动时抛错。用户设备多时调大。见[连接数](limits.md#连接数)。 |
| `exporters` | `{ name: Exporter }` | 把空间复制到另一个数据库的导出器，比如 [`d1Exporter`](#d1exporterdb-id--tables-)。见[导出](../../guides/zh-CN/exports.md)。 |
| `exportDelay` | `number` | 一次写入到它被导出之间的毫秒数，默认 60,000。导出失败后至少 1 秒再重试，间隔逐次翻倍，最长 1 小时。必须不小于 0，且足够小，使导出时间早于 2262 年，否则对象启动时抛错。 |
| `exportBudget` | `number` | 一次 alarm 开始导出调用的时间，单位毫秒，默认 600,000；到点时仍在进行的调用会做完，下一次 alarm 接着导出。一次调用超过这么久、或到 alarm 开始后 14 分钟仍未应答，这次尝试失败，按退避重试。最大 780,000，让在它末尾开始的一块仍有一分钟完成它的调用，否则对象启动时抛错。 |

</details>

- **已退役的表在 30 天后删除**，从这张表首次退役时算起，留出时间把它的行从存储中复制出来。其他表里通过 `REFERENCES` 引用它的行保持原样。已退役的列留在存储中，不再使用。
- **退役不能回滚。** 仍然声明已退役名字的发布（比如上一个发布）会在每个记录了它已退役的空间里抛错：请改为向前发布。见[升级](../../guides/zh-CN/upgrading.md)。
- **不要覆盖 `alarm()` 或调用 `setAlarm`。** Syncline 管理对象唯一的 alarm，导出和你自己的定时任务共用它。
- **下面的方法是 protected 的。** 从你自己的方法中调用它们；无法通过 RPC 访问。

#### 云端表

- 云端定义要声明同步表的每一列，存储类型、默认值和主键都要相同，主键列不能用 `$onUpdate`。否则对象启动时抛错；`cloud` 中把一张表列了两次（同一个定义用两个键也算），或有两张名字只差大小写的表时，也一样。
- 云端定义自己声明的外键不生效，不管声明了什么：删除它引用的行，它的行会留下。执行级联的是同步表的外键。
- 主键列的顺序就是 `primaryKey()` 列出它们的顺序，所以要按 schema 中的顺序列出。
- 设备永远收不到只在云端的列。只改变只在云端的列的服务端写入，仍会把这一行重新发给设备，所以把经常变化的值放在只有云端才有的表里。
- 只在云端的列使用 `text()`、`integer()`、`real()` 或 `blob()` 类型。[其他声明在已有的表上会失败](edge-cases.md#类型不常见的只在云端的列在已有的表上会失败)。
- Syncline 建只在云端的列时不带 `NOT NULL`，所以这种列上的 `.notNull()` 不会拒绝 null。
- 在云端，表上声明的索引（同步表也一样）Syncline 一个都不建，只建外键列上的索引和桶规则需要的索引。

#### 只读表

- 只读表必须在 schema 中，而且只能引用只读表：从可写表级联的删除会删掉它的行。否则对象启动时抛错。
- 设备写入涉及只读表时会被[暂扣](errors.md#被暂扣的写入)。把这张表声明为只读的应用永远不会推送这样的写入：它的本地写入会抛错。
- 要把已有的表改为只读，先发布不再写入它的应用更新。尚未更新的应用对它的写入会被暂扣。

#### `mutate(write)`

一次服务端写入：在一个事务中同步运行 `write(tx)`。`write` 不能是 async 函数：TypeScript 会对返回 Promise 的 `write` 报错，运行时它也会抛错并回滚，`write` 返回之后再调用 `tx` 的方法也会抛错。

```ts
  addNote(id: string, body: string) {
    this.mutate((tx) => tx.upsert(note, { id, body }));
  }
```

`tx` 是一个 `Transaction`：`select`，外加按主键的 `insert`、`upsert`、`update` 和 `delete`。违反规则（比如某项[限制](limits.md#大小)）的写入会抛错并回滚。

- `insert` 已存在的行，什么都不改。
- `upsert` 已存在的行，只有你给出的某一列与现值不同（包括字母大小写）时才修改。否则什么都不改：不产生版本、下载和导出，`$onUpdateFn` 列保持原值。SQLite 按数值比较数字，所以用 `1.0` 代替 `1` 算作没有变化。
- `update`，以及只给主键的 `upsert`，总会修改这一行，设备会重新下载它。`update` 只给要改的列：给出的每一列的索引条目都计费（见[服务端写入](limits.md#服务端写入)）。

#### `truncate(options?)`

立即截断这个空间的变更历史。云端只在历史超过约 64 MiB 和数据量 1/4 中较大的那个时才自己截断（[限制](limits.md#云端存储)）。

- `truncate()` 把历史截到那个上限的约 3/4，和历史超过上限时云端自己做的一样。
- `truncate({ toLatest: true })` 删除历史，一直到最新一次写入。在批量导入的最后一次写入之后、历史还短时立即调用一次。导入之前同步过的设备和导出随后会重新下载或导出全部内容，所以在设备首次同步之前做代价最小。

普通对象形式的 `{ toLatest?: boolean }` 以外的选项（包括拼错的选项名）会抛出 `TypeError`。

- 最后一次同步早于保留的历史的设备，下次同步时重新下载全部内容，待上传的写入保留。还在历史之内的设备继续只下载变更。
- 在保留的历史之前开始的完整下载和导出会重新开始，已完成的导出也一样。每次写入后都截到最新，可能让它们一直完成不了。
- 每删掉一次写入约计 1 行写入。主键超过约 1 MB 的写入算作多次。
- 它一次删完，和它之前、中间没有 `await` 的写入一起提交：如果对象被重置（比如超出 CPU 上限），这些都不会保留。
- 在写入之中调用（比如在 `mutate` 的回调里）会抛出 `Error`。请在写入返回之后调用。

#### `held(options?)` 和 `resubmit(client, id, changes?)`

`held({ limit?, after? })` 返回云端暂扣的写入：`{ client, id, reason, version, at, changes }[]`。

- `changes` 是设备推送的内容，类型为 `unknown`：有缺陷的设备可能推送不是合法改动的内容。
- 每页默认最多 100 条，改动较大时更少。要取下一页，把最后一条的 `version` 作为 `after` 传入，直到返回空页为止。

`resubmit(client, id, changes?)` 重新执行一条被暂扣的写入。传入 `changes` 替换原有改动，传入 `[]` 丢弃这条写入。`patch` 给出的值如果和行里已有的值相同，就什么都不改，设备也不会重新下载这一行。以下情况它会抛错：

- 这条写入已不再被暂扣；
- 改动（传入的或原有的）无法读取，比如含有孤立代理项的文本，或与其列类型不同的值；
- 改动涉及只读表；
- 改动多次指向同一行；
- 改动涉及已退役的表或列。上传会丢弃这些值，但重新提交不会：传入不含它们的 `changes`。

[被暂扣的写入](errors.md#被暂扣的写入)描述了完整流程。

#### `schedule(name, at)`、`unschedule(name)` 和 `scheduled`

你自己的定时器。`schedule(name, at)` 让对象最迟在 `at`（epoch 毫秒）调用 `scheduled(name)`，`unschedule(name)` 取消它。通过覆盖 `scheduled` 处理这些调用：`protected override scheduled = (name) => …`。

- **名字**不能以 `syncline:` 开头，并且必须是格式正确的文本，不含孤立代理项。
- **`at`** 必须是不小于 1、不超过 9,223,372,036,854 的数（2262 年，Cloudflare 接受的最晚闹钟时间），否则 `schedule` 会抛错。想尽快执行就传 `Date.now()`。
- **一次 `schedule` 可能让 `scheduled(name)` 运行不止一次**：如果对象在运行期间被重置，它会再运行一次。让它可以安全地重复执行。
- **它抛出的错误会被报告，不会重试。** 见[云端代码中的错误](errors.md#云端代码中的错误)。
- **给它对其他服务的请求设置超时。** 它运行期间到期的定时工作要等它返回，比如导出、后台步骤，以及共享空间重试的实时更新。
- **重置对象的任务会推迟它。** 见[反复导致对象重置的任务会暂停一天](edge-cases.md#反复导致对象重置的任务会暂停一天)。

### `forward(request, namespace, verify)`

在你的 Worker 的 `fetch` 中应答私有空间的同步请求。它从请求中取出 token 传给 `verify`，再把请求转发给以 `verify` 返回的 `space` 命名的 Durable Object。

```ts
    if (pathname === '/sync')
      return forward(request, env.USER_SPACE, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { space: user.id, expiresAt: user.expiresAt };
      });
```

- **`namespace`** 是你的 `SynclineSpace` 类的 Durable Object 命名空间。
- **`verify(token)`** 对你接受的 token 返回 `{ space, expiresAt }`，`expiresAt` 为 epoch 毫秒；返回 `undefined` 表示拒绝。被拒绝的 token，以及 `expiresAt` 已过的 token，得到 401 应答。JWT 可以用 [`jwtVerifier`](#jwtverifieroptions) 构建它。
- **拒绝 token 要返回 `undefined`，不要抛错。** 捕获你的 token 库对过期或无效 token 抛出的错误。除非你的 `fetch` 捕获了它，`verify` 抛出的错误得到的是 500 而不是 401 应答：设备的 `downloadError` 显示 500，Web 上只显示网络错误，你的 Worker 每次尝试都会记录一个未捕获的错误。
- **`verify` 返回无法传递的 `space` 或 `expiresAt` 时它会抛错**：这是 `verify` 的错误。`space` 必须是非空文本，不含 NUL、换行、孤立代理，首尾没有空格或 Tab，否则把它带给对象的请求头装不下。`expiresAt` 必须是有限正数。
- **任何来源的 Web 应用都能通过它同步。** 它应答浏览器的 CORS 预检请求，并允许任何来源读取它的响应。

### `restoreSpace(namespace, name, at)`

把私有空间 `name` 恢复到最近 30 天内的时间 `at`（epoch 毫秒）。共享空间不能恢复。`name` 为空，或 `at` 不是有限正数时，它会抛错。

- **恢复可能没有生效时它被拒绝**，比如连接中断之后，或同时进行的另一次调用安排的恢复先生效了。再调用它，直到它成功。
- **在已经生效的恢复之后再调用，会再次恢复到 `at`**，丢弃此后的写入。
- **导出器只在空间的下一次写入时带着 `reset` 重新导出。** 见[重建或恢复之后](../../guides/zh-CN/exports.md#重建或恢复之后)。

### `eraseSpace(namespace, name)`

删除私有空间 `name` 在云端存储的一切：它的行（包括只有云端才有的表）、历史和它安排的任务。用户删除账号时用它。`name` 为空时它会抛错。不要自己用 `ctx.storage.deleteAll()` 删除对象的存储：正在运行的空间会继续读已经不存在的表，每个同步请求都失败，直到它重启。

- **先拒绝这个用户的 token。** 只要 `verify` 还接受某台设备的 token，那台设备上还在等待的写入就会再次上传，把它们的行重新写回来。JWT 在过期前一直有效，所以要让 `verify` 根据已删除用户的名单（比如一张 D1 表）拒绝这个用户，名单至少保留到他的 token 全部过期。
- **token 仍被接受的设备会重新下载全部数据。** 它们的连接会关闭，这次下载会删除设备上的行。
- **导出目的地保留它们的行**，直到这个空间再次被写入。请自己删除目的地里这个空间的行；D1 要[挡住迟到的块](../../guides/zh-CN/exports.md#重建或恢复之后)。
- **30 天内 `restoreSpace` 能把它恢复回来。** 之后，数据就没有了。
- **空间可能没有被删除时它被拒绝**，比如连接中断之后，或同时进行的 `restoreSpace` 调用安排的恢复先生效了。再调用它，直到它成功。

### `d1Exporter(db, id, { tables })`

返回一个导出器，把 `id` 指向的私有空间复制到 D1 数据库 `db`。`tables` 把每张导出的同步表映射到它的 D1 表：`{ note: 'exported_note' }`。把它传给 `exporters`。

- **D1 表由你自己创建。** 每张表有一个 `space` 列，加上所有同名的同步列，主键是 `space` 加上同步表的主键，主键列不带 `COLLATE`。同步列不能叫 `space`。`syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID` 按 `tables` 保存每个空间的位置。修改 `tables` 后，每个空间从头导出。
- **D1 表缺少某个同步列时，导出失败**，并不断重试，直到你加上这一列。离开同步的列被置为 null。
- **一个空间只用一个 `d1Exporter` 导出到一个 D1 数据库**，并用 `getByName` 访问空间。见[导出到 D1](../../guides/zh-CN/exports.md#导出到-d1)。

### 共享空间

由云端为许多用户写入的数据。[共享空间指南](../../guides/zh-CN/shared-spaces.md)一步步地搭建一个。

#### `SharedDefinition`

`{ schema, rules, shards?, chunkRows? }`：入口 Worker 和共享空间都读取的内容。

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

| 字段 | 说明 |
|---|---|
| `schema` | 空间的表。 |
| `rules` | 桶规则：规则名 → 表名 → `{ where?, by? }`；有其他键会抛错。见[桶规则](../../guides/zh-CN/bucket-rules.md)。 |
| `shards` | 广播分片数，默认 16，必须是不超过 10,000 的正整数，否则 `forwardShared` 和共享空间会抛错。修改前先读[共享空间](limits.md#共享空间)。 |
| `chunkRows` | 新设备起步用的保存点之间被修改的行数，正整数，默认 1,000；其他值会让对象启动时抛错。 |

- **`where`** 是一个静态 SQL 谓词，只读取该表的列。文本用单引号写：双引号里只能写列名，以及点号前的名字（例如表名），否则空间启动时抛错。
- **`by`** 列出桶列：整数或文本类型的同步列，每列一次。
- **一行属于桶 `[ruleName, ...byValues]`**，条件是它满足 `where`，且它的桶列都不为 null。
- **规则需要一个名字和至少一张表**，规则中的表声明的 `by` 列数量相同、类型相同。

#### `SynclineSharedSpace`

共享空间的 Durable Object 类。继承它，并调用 `super(ctx, env, { ...definition, broadcast, cloud?, validation?, onEvent?, retired? })`。选项类型不对或超出范围时，对象启动时抛错。

```ts
export class SharedSpace extends SynclineSharedSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { ...shared, cloud, broadcast: (bindings) => bindings.SHARED_BROADCAST });
  }
```

- **`broadcast`** 是一个从 `env` 返回广播命名空间的函数。
- **`cloud`、`validation`、`onEvent` 和 `retired`** 与 `SynclineSpace` 上的相同。`rules` 中的 `where` 也可以读取只在云端的列。
- **`mutate(write)` 是写入的唯一途径**，从你自己的方法中调用。在这里它返回一个 Promise：请 await 它。`write` 本身仍须同步。
- **`schedule`、`unschedule` 和 `scheduled`** 与 `SynclineSpace` 上的相同，它的 alarm 也以同样方式管理。
- **按名字访问对象**（`getByName` 或 `idFromName`）。它的广播分片以它的名字命名，所以不带名字的 ID（`idFromString`、`newUniqueId`）会抛错，名字长到放不下分片名时也会抛错。见[共享空间](limits.md#共享空间)。

#### `SynclineBroadcast`

广播分片的 Durable Object 类，分片持有设备的实时连接。继承它，并调用 `super(ctx, env, sharedNamespace, onEvent?)`。没有命名空间，或 `onEvent` 不是函数时，对象启动时抛错。

```ts
export class SharedBroadcast extends SynclineBroadcast<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, env.SHARED_SPACE);
  }
}
```

不要覆盖 `alarm()` 或调用 `setAlarm`：它在自己的 alarm 中关闭已过期的连接。

#### `SynclineSharedEntry`

应答下载的 Worker 入口，前面有 Workers Cache。继承它并实现 `shared()`，返回共享空间的命名空间。

```ts
export class SharedEntry extends SynclineSharedEntry<Env> {
  protected shared() {
    return this.env.SHARED_SPACE;
  }
}
```

#### `forwardShared(request, route, verify)`

在你的 Worker 的 `fetch` 中应答共享空间的同步请求。

```ts
    if (pathname === '/shared') {
      const route = { entry: ctx.exports.SharedEntry, broadcast: env.SHARED_BROADCAST, space: 'shared', definition: shared };
      return forwardShared(request, route, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { buckets: bucketsOf(user), expiresAt: user.expiresAt };
      });
    }
```

- **`route`** 是 `{ entry, broadcast, space, definition }`：你的入口、广播命名空间、共享空间的名字，以及它的 `SharedDefinition`。
- **`verify(token)`** 对你接受的 token 返回 `{ buckets, expiresAt }`，返回 `undefined` 表示拒绝。被拒绝的 token，以及 `expiresAt` 已过的 token，得到 401 应答。与 `forward` 相同，拒绝要返回 `undefined`，不要抛错。
- **`entry` 就是 `ctx.exports.<YourEntry>` 本身。** Syncline 以订阅作为 props 调用它，不带 props 访问入口会抛错。
- **`buckets`** 是用户读取的桶：`[ruleName, ...params]`，文本列用字符串，整数列用数字。用户的访问权限没变时，为该用户的每个 token 返回相同的桶：设备的桶少了一个，就会[重新下载全部内容](edge-cases.md#从订阅去掉桶会重新下载全部内容)。
- **`verify` 出错时它会抛错**：桶违反规则、桶超过 256 字节、订阅按 JSON 编码后超过 8,192 字节，或 `expiresAt` 不是有限正数。
- **任何来源的 Web 应用都能通过它同步**，与 `forward` 相同。

### 安全

- token 过期时访问结束：每个 HTTP 拉取请求都调用 `verify`，但请求随后会继续下载最多 32 块，共享空间的按其 token 授予的订阅下载，`expiresAt` 之后不再生成新块；已打开的连接会一直保有其 token 授予的空间或订阅，直到 `expiresAt`，所以在撤销访问必须很快生效的场合，让 token 的有效期短一些。
- 共享空间的拉取 URL 带有桶参数和主键（在游标中；在已落地的订阅中则经过 base64 编码，并未加密），所以它们会出现在所有记录 URL 的地方：桶参数和共享表的主键请用不透明的 ID，不要用邮箱或名字。
- Syncline 限制每次拉取的工作量，但不限制一个有效 token 拉取的频率；一个拉取请求最多下载 32 块，缓存未应答的每一块都会读取计费行：如果 token 可能落入恶意者手中，在同步路由上添加速率限制规则。

### 类型

`SynclineEvent`（`onEvent` 收到的事件；见[事件](errors.md#事件)）、`Transaction`（`mutate` 的 `tx`）、`Exporter`（`{ position(): Promise<string | undefined>; write({ from, next, reset, patch }): Promise<void> }`）、`Identity`（`{ space, expiresAt }`）、`SharedIdentity`（`{ buckets, expiresAt }`）、`Bucket`、`BucketRules`、`Change`（一次写入中改动的一行）、`ValidationError`。

## `syncline/cloudflare/jwt`

### `jwtVerifier(options)`

返回一个校验 JWT 的函数，用作 `forward` 和 `forwardShared` 的 `verify`。你的 Worker 需要安装 `jose` 6.2 或更高版本。

```ts
export async function verifyToken(token: string, secret: string): Promise<User | undefined> {
  return jwtVerifier<Omit<User, 'expiresAt'>>({ secret })(token);
}
```

这个函数解析为 token 的 claims 加上 `expiresAt`（它的 `exp`，epoch 毫秒），或者解析为 `undefined` 以拒绝这个 token。把 claims 映射成 `{ space, expiresAt }` 或 `{ buckets, expiresAt }`。

| 选项 | 类型 | 说明 |
|---|---|---|
| `jwks` | `string \| URL` | 你的身份提供方的密钥集（JWKS）的 URL，比如 Auth0、Clerk、Firebase 或 Supabase。 |
| `secret` | `string` | 你自己的登录接口签发的 HS256 token 的密钥。其他算法的 token 会被拒绝。`jwks` 和非空的 `secret` 二选一。 |
| `issuer` | `string \| string[]` | token 必须写明的签发方。用 `jwks` 时必填：Firebase 这样的身份提供方用同一个密钥集签发所有项目的 token，签发方才能指明是你的项目，比如 `https://securetoken.google.com/<projectId>`。用 `secret` 时不填就不检查。 |
| `audience` | `string \| string[]` | token 必须写明的受众。不填时不检查。如果你的身份提供方用同一个签发方为多个 API 或应用签发 token（比如 Auth0 和 Google 登录），请设置它：不设置时，发给其中另一个的 token 也会被接受。 |

- **创建时会抛错**，如果既没有密钥也没有密钥集 URL、两者都给了、用了 `jwks` 却没给 `issuer`，或者某个选项类型不对。
- **它拒绝没有 `exp` 的 token**，也拒绝签名不对、已经过期、或写明其他签发方或受众的 token。
- **它不容许时钟偏差。** 按 Worker 的时钟，token 从 `exp` 那一刻起被拒绝；带 `nbf` 的 token 在 `nbf` 之前也被拒绝。所以 Worker 的时钟比签发方慢时，带 `nbf` 的 token 会被短暂拒绝，设备随后重试。你自己的接口签发 token 时不要写 `nbf`。
- **拉取不到密钥集时，它返回的 Promise 会 reject。** 这样身份提供方故障时应答 500，在你的 Worker 日志里是一个服务端错误，而不是 401，后者看起来像 token 有问题。两种情况设备都会重试。
- **使用 `jwks` 时，在 `fetch` 之外只创建一次，**让各个请求共用它缓存的密钥集。密钥集 10 分钟后会重新拉取；遇到用它没有的密钥签名的 token 时，最多每 30 秒重新拉取一次。
- **没有 `kid` 的 token 会被拒绝**，如果密钥集里有多个密钥与它匹配。
- **类型参数标注你期望的 claims 类型。** 运行时不检查。
- **它无法在 token 过期前吊销它。** 要提前拒绝某个用户，比如在 [`eraseSpace`](#erasespacenamespace-name) 之前，在 `verify` 里调用它之后再查一遍被拒用户的名单。这样会拒绝新的请求和连接，已经打开的请求和连接不受影响（见[安全](#安全)）。
