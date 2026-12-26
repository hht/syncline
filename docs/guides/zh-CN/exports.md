<!-- Translated from docs/guides/exports.md; update both in the same commit. -->

# 导出

[English](../exports.md) | 简体中文

导出器把私有空间的行复制到别处：用于跨用户查询、分析、搜索的数据库。只有私有空间（`SynclineSpace`）有导出器。

`d1Exporter` 写入 D1。导出到别处时，[自己写一个](#自己写导出器)。

## 导出到 D1

为每张导出的表建一张 D1 表，再建位置表：

```sql
CREATE TABLE exported_note (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id));
CREATE TABLE syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID;
```

- `space` 存空间的名字。
- 表的每个同步列保持原名。同步列不能叫 `space`：这会让导出失败。
- 主键必须是 `space` 加上同步表的主键，没有其他唯一索引，主键列也不带 `COLLATE`。用 `NOCASE` 时，主键 `a` 和 `A` 会共用 D1 里的一行：写入其中任一个都会覆盖这一行，删除其中任一个都会删掉它。
- 其他列都要允许 null：离开同步的列会被置为 null，而 SQLite 不能去掉列上的 `NOT NULL`。
- 导出的表之间不要声明外键。D1 会强制外键，而导出按表名顺序写入，一行可能先于它引用的行到达。
- 行不超过约 1,000 字节的表用 `WITHOUT ROWID` 建：表按主键只存一份行，新增一行计 1 次写入，而不是 2 次。
- 行更大的表建成普通表，比如 `exported_note`，因为一条笔记可能更长。在 `WITHOUT ROWID` 表里，这样的行会溢出到单独的页：2,000 字符的行占用 2.2 倍存储，读取慢一倍（[WITHOUT ROWID](https://sqlite.org/withoutrowid.html)）。

在空间的构造函数中创建它，写明每张表的目的地：

```ts
    const d1 = d1Exporter(env.EXPORTS, ctx.id, { tables: { note: 'exported_note' } });
```

然后把它传给 `exporters`，与示例中[来自设备的请求](requests.md)的导出器并列：

```ts
        exporters: { d1, requests: { position: async () => this.#requestsAt(), write: (chunk) => this.#sendRequests(chunk) } },
```

- 每一块是一个 D1 [batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)，D1 把它作为一个事务执行。
- 每一块为位置计 2 行写入，一行用于认领这个空间，一行用于保存位置。它新增的每一行，在 `WITHOUT ROWID` 表中再计 1 行，在普通表中计 2 行；更新或删除的每一行计 1 行。
- 不在 `tables` 里的表不导出。从中移除或改映射到另一张 D1 表的表，其行留在原来那张 D1 表中。
- 先给 D1 表加列，再给同步表加列。在那之前，导出失败并发出 `export.failed`，不断重试，什么都不写。
- 离开同步的列在 D1 中被置为 null。离开同步的表会删除这个空间在其中的行。
- 保留 D1 表及其列，直到每个空间都导出过把它们移出同步的那次改动。清空 D1 已经没有的列会让导出失败，直到你把它加回来。
- 修改 `tables` 后，每个空间在下次写入时从头导出。若要在对象下次启动时就导出，同时在 `exporters` 中给导出器改名。
- 一个空间只用一个 `d1Exporter` 导出到一个 D1 数据库。不支持第二个（导出其他表的，或另一个 Durable Object 类用了同一个空间名的）：它们会轮流接管位置，每次都从头导出，只有同时运行时才以 `export.failed` 失败。
- 保留 `syncline_export_position` 的行，即使在 `eraseSpace` 之后。每一行只存空间的名字、它的 epoch 和位置，挡住这个空间之前导出的迟到块。
- 一张表最多导出 98 列。D1 每条语句最多绑定 100 个参数。
- 用 `getByName` 访问空间。只有按不超过 1,024 字节的名字访问对象时，Cloudflare 才会给它名字（[`name`](https://developers.cloudflare.com/durable-objects/api/id/#name)）。没有名字时，导出抛错并重试，而不会写到别的键下。

## 时机

- 第一次导出在写入后约 60 秒执行（`exportDelay`）。手动验证时，至少等这么久再查询目的地。
- 空间里任何同步表的写入都会触发每个导出器，不论它导出哪些表；即使它的表都没变，`d1Exporter` 每次运行也会向 D1 写至少两行。`exportDelay` 越长，一次运行合并的写入越多，费用越低，目的地也越滞后。
- 导出失败会退避重试，间隔最长 1 小时。
- 每次闹钟最多用 10 分钟开始导出（`exportBudget`），然后在下一次继续。届时仍在进行的写入，只要在 alarm 开始后 14 分钟内结束，就会先做完。
- 部署新增的导出器，会在该空间的对象下次启动或下次写入时收到完整快照。

测试中把 `exportDelay` 设为 0。见[测试](testing.md)。

## 重建或恢复之后

重建的空间，或用 `restoreSpace` 恢复到目的地最后一次导出之前某个时间的空间，不再认识目的地保存的位置。它的下一次导出是一份完整快照：

- `reset` 为 `true`。
- `patch` 以 `clear` 开头。

先删除为这个空间导出过的所有行，再写入快照。`d1Exporter` 会自己做这件事。

`restoreSpace` 之后，这发生在空间的下一次写入时。

`eraseSpace` 之后，目的地保留这个空间的行，直到这个空间再次被写入。请自己删除它们。对 D1，在同一个 batch 里提高这个空间的 epoch，这样这个空间上一次导出仍在路上的块就什么都写不进去：

```ts
  await eraseSpace(env.USER_SPACE, space);
  // One batch, one transaction: raising the epoch fences off a chunk the space's last export may still have on its way to D1.
  await env.EXPORTS.batch([
    env.EXPORTS.prepare('UPDATE syncline_export_position SET epoch = epoch + 1 WHERE space = ?').bind(space),
    env.EXPORTS.prepare('DELETE FROM exported_note WHERE space = ?').bind(space),
  ]);
```

## 自己写导出器

导出器有两个方法：

- `position()` 返回目的地上次保存的位置；第一次导出之前返回 `undefined`。返回其他任何值（包括 `null`）都会让导出从头开始，并作为错误上报：此时第一块带有 `reset`，`from` 就是这个值。
- `write({ from, next, reset, patch })` 写入一块改动，并把 `next` 保存为新位置。

把行和 `next` 一起保存，且只在保存的位置仍等于 `from` 时保存。这样重试或重叠的调用不会改动任何东西。也可以像 `d1Exporter` 那样，在 `position()` 中认领目的地，只在这次认领仍是最新时写入。失败时抛错；Syncline 会从同一位置重新投递这一块。

`patch` 包含这些操作：

| `op` | 含义 |
|---|---|
| `put` | 当前整行，包含所有同步列，按存储的样子给出：以列名为键，布尔值为 0 或 1，时间戳为数字，JSON 为文本 |
| `del` | 这个主键的行已不存在 |
| `clear` | 删除为这个空间导出的所有行；随后是一份完整快照 |
| `drop` | 不带 `columns`：删除这个空间在这张表的行；这张表离开了同步，或者它的行随后重新发来。带 `columns`：这些列离开了同步 |

[`d1Exporter`](../../../src/features/d1.ts) 是一个完整的例子：一块中的每条语句只在它的 `position()` 所做的认领仍是最新时执行，这也挡住了超时运行迟到的块，最后一条保存 `next`。
