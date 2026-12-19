<!-- Translated from docs/reference/faq.md; update both in the same commit. -->

# 常见问题

[English](../faq.md) | 简体中文

## 使用

### 离线时应用还能用吗？

能。读写都走本地数据库，设备重新联网后写入会自动上传。

### 网络恢复后会立刻同步吗？

不一定立刻同步。连接断开后，设备在随机时间重试，每次失败后等待更久，直到上限。见[时间](limits.md#时间)。

要立刻重连，在网络监听（例如 `expo-network` 的 `addNetworkStateListener`）报告设备从离线变为在线时调用 `reconnect()`。只在这个变化时调用：`reconnect()` 也会断开正常工作的连接。它只重连被调用的那个空间，所以每个已打开的共享空间也要调用。

### 两台设备改同一行会怎样？

云端按列、按到达顺序执行写入。两台设备改了同一列时，后到的写入生效；改的是不同列时，两边的修改都保留。

删掉的行保持删除：另一台设备在得知删除之前对它的修改会被丢弃，不报错。

如果几列的值必须放在一起才有意义，把它们作为一组列进 [`atomic`](api.md#opensynclineoptions)：设备写入改了其中任意一列，就把它们全部上传，整组由后到的写入决定。

### 怎么知道同步完成了？

调用 `await syncline.sync()`。设备追上云端、且云端确认了所有本地写入后，它才会完成。

要做实时状态显示，读取 `status()` 或用 `onStatus` 订阅。`status().pending` 是尚未确认的写入数。

### 怎么让用户退出登录？

先上传这个用户的写入，再关闭数据库：

1. 停止写入。
2. 调用 `await syncline.sync()`。如果它被拒绝，`status().pending` 就是还没上传的写入数。
3. 调用 `await syncline.close()`，并给 `SynclineProvider` 传入 `undefined`。在 iOS 和 Android 上，还要调用 `stopBackgroundSync()`。

之后用下一个 `userID` 打开数据库时，会清除这个用户的私有数据和仅本地表，保留共享空间。如果还有待上传的写入，打开会失败并抛出 `PendingWritesError`，什么都不清除。`delete()` 会立即删除数据库，连同还没上传的写入，而且不报错。

### 怎么删除用户的账号？

1. 在设备上调用 `delete()`，删除本地数据库。
2. 在你的 Worker 里，让 `verify` 拒绝这个用户的 token，再对这个用户的空间调用 `eraseSpace`。
3. 自己从导出目的地和共享空间里删除这个用户的行。D1 的做法见[导出](../../guides/zh-CN/exports.md#重建或恢复之后)。

见 [`eraseSpace`](api.md#erasespacenamespace-name)。

### 怎么修改表结构？

先部署云端，再发布应用。

- **新增表或列**：两边都声明。设备会重新下载这张表。
- **删除表或列**：两边都写进 `retired`。已退役的名字不能再用。应用先于云端发布时，它插入的行如果缺少云端仍声明为 `notNull` 且没有默认值的列，会被云端扣留。

新增表或列后，没升级的应用照常同步。退役了旧应用还在用的表或列后，旧应用会停止同步（`updateNeeded`），直到升级。

把云端回滚到仍然声明某个已退役名字的版本，等同于再次使用它：每个已把这个名字记录为退役的空间，启动时都会抛错。

### 怎么在用户之间共享数据？

使用共享空间。数据由云端写入，每台设备只下载其 token 允许的部分。详见[共享空间指南](../../guides/zh-CN/shared-spaces.md)，以及 [API](api.md#opensharedname-options) 中的 `openShared()`。

### 应用能在后台同步吗？

iOS 和 Android 可以。使用 `syncline/expo/background` 中的 `defineBackgroundSync` 和 `startBackgroundSync`。

在 iOS 上，有待上传的写入时，用户离开应用后应用还会继续运行一段时间，让它们传完。时长由 iOS 决定。这段时间结束时仍在等待 `uploadDelay` 的写入，会在应用下次运行时上传。

### 能用 Expo Go 吗？

不能。Syncline 需要[开发构建](https://docs.expo.dev/develop/development-builds/introduction/)。

### 怎么连接 `wrangler dev`？

给 `openSyncline` 传入 `allowCleartext: true`，地址用[在应用中使用](../../../README.zh-CN.md#4-在应用中使用)中给出的。其他场合一律用 `https://`。

## 报错

每种报错的含义和处理方法见[报错](errors.md)。
