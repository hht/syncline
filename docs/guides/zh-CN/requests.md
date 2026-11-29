<!-- Translated from docs/guides/requests.md; update both in the same commit. -->

# 来自设备的请求

[English](../requests.md) | 简体中文

设备不能写共享空间。要让用户修改共享数据，设备在自己的私有空间里插入一条请求。一个导出器把新请求发给共享空间，共享空间对每条请求只应用或拒绝一次。结果随后回到设备的私有空间。

设备离线时，请求和它的其他写入一起等待。如果应用在线且需要立即得到答复，改为调用你自己 Worker 的一个端点，由它调用共享空间的方法。

本指南沿用[示例 Worker](../../../examples/cloudflare)，其中一条请求重命名用户所在团队的一个共享文档。它建立在[共享空间](shared-spaces.md)和[导出](exports.md)之上。

## 1. 表

私有空间的两张同步表：设备插入请求，云端写入结果。

```ts
/** A device's request that the cloud rename a shared document: devices insert it and never change it. */
export const request = sqliteTable('request', { id: text().primaryKey(), document_id: text().notNull(), title: text().notNull() });

/** The cloud's answer to a request, under the request's id: devices only read it. */
export const requestResult = sqliteTable('request_result', { id: text().primaryKey(), status: text().notNull(), reason: text() });
```

在应用的 schema 中声明这两张表，并在私有空间中把 `requestResult` 声明为只读，这样设备无法覆盖结果。

两个空间各自另有一张 cloud-only 表：

```ts
/** Private space, cloud only: how far the requests exporter has got, in one row. */
export const requestPosition = sqliteTable('request_position', { id: integer().primaryKey(), position: text().notNull() });

/** Shared space, cloud only: every request it handled, by private space, with its outcome. */
export const answeredRequest = sqliteTable(
  'answered_request',
  { space: text().notNull(), id: text().notNull(), status: text().notNull(), reason: text() },
  (table) => [primaryKey({ columns: [table.space, table.id] })],
);
```

## 2. 共享空间对每条请求只检查并应用一次

共享空间只知道私有空间的名字，即你的 `verify` 返回的用户，不知道用户 token 中的声明。把它检查请求所需的信息存在它自己的 cloud-only 表中：

```ts
/** Shared space, cloud only: the teams each user is in, kept in step by your backend, as tokens carry them only to devices. */
export const teamMember = sqliteTable('team_member', { user_id: text().notNull(), team_id: text().notNull() }, (table) => [
  primaryKey({ columns: [table.user_id, table.team_id] }),
]);
```

每当用户的团队变化，你的后端就替换它的团队，这样被移出团队的用户立即失去权限。每个用户的变化一次只发一个，同时发出的两个可能以任意顺序到达：

```ts
  setTeams(userID: string, teams: string[]) {
    return this.mutate((tx) => {
      for (const { team_id } of tx.select().from(teamMember).where(eq(teamMember.user_id, userID)).all())
        if (!teams.includes(team_id)) tx.delete(teamMember, { user_id: userID, team_id });
      for (const team_id of teams) tx.insert(teamMember, { user_id: userID, team_id });
    });
  }
```

给共享空间加一个方法。每条请求在自己的写入中执行，这次写入同时记录它的结果，所以再次发来的请求不会改动任何东西：

```ts
  async renameDocuments(space: string, requests: (typeof request.$inferSelect)[]): Promise<Outcome[]> {
    for (const { id, document_id, title } of requests) {
      const answeredBefore = and(eq(answeredRequest.space, space), eq(answeredRequest.id, id));
      try {
        await this.mutate((tx) => {
          if (tx.select().from(answeredRequest).where(answeredBefore).all().length > 0) return;
          // The same answer for a document of another team as for a missing one, so a request cannot tell them apart.
          const member = and(eq(teamMember.team_id, document.team_id), eq(teamMember.user_id, space));
          if (tx.select().from(document).innerJoin(teamMember, member).where(eq(document.id, document_id)).all().length === 0)
            throw new Rejection(`No document ${document_id} in your teams`);
          tx.update(document, { id: document_id, title });
          tx.insert(answeredRequest, { space, id, status: 'applied' });
        });
      } catch (error) {
        // A row the request would leave invalid refuses it: retrying would fail the same way every time.
        if (!(error instanceof Rejection || error instanceof ValidationError)) throw error;
        await this.mutate((tx) => tx.insert(answeredRequest, { space, id, status: 'rejected', reason: error.message }));
      }
    }
    const ids = JSON.stringify(requests.map((r) => r.id));
    const outcomes = 'SELECT id, status, reason FROM answered_request WHERE space = ? AND id IN (SELECT value FROM json_each(?))';
    return this.ctx.storage.sql.exec<Outcome>(outcomes, space, ids).toArray();
  }
```

- 凡是由请求本身决定的拒绝，都抛出 `Rejection`，比如不存在或无权访问的文档。来自空间的 `validation` 或其值检查的 `ValidationError` 同样拒绝请求：请求要写入的行违反了某条规则，可能是请求没有设置的列。这次写入回滚，第二次写入记录原因。
- 其他任何错误都让调用失败，导出会退避重试。只把它们留给暂时的故障：这个用户之后的请求都会等在它后面。
- 对无权访问的文档，给出和不存在的文档一样的答复，这样请求无法探知哪些文档存在。

## 3. 私有空间发送它的请求

给私有空间加一个导出器。在空间的构造函数中创建它，这样它可以调用空间的方法：

```ts
        cloud: { requestPosition },
        readOnly: [requestResult],
        // Exports run after the constructor, so the requests exporter can call this object's methods.
        exporters: { d1, requests: { position: async () => this.#requestsAt(), write: (chunk) => this.#sendRequests(chunk) } },
```

它的 `write` 发送还没有结果的请求，然后在一次服务端写入中写入它们的结果和新位置：

```ts
  async #sendRequests({ from, next, patch }: Parameters<Exporter['write']>[0]) {
    const space = this.ctx.id.name;
    if (space === undefined) throw new Error('This space has no name to send requests under: reach it with getByName');
    const sent = patch.flatMap((op) => (op.op === 'put' && op.table === 'request' ? [op.row as typeof request.$inferSelect] : []));
    const answered = new Set(
      this.ctx.storage.sql
        .exec<{ id: string }>(
          'SELECT id FROM request_result WHERE id IN (SELECT value FROM json_each(?))',
          JSON.stringify(sent.map((r) => r.id)),
        )
        .toArray()
        .map(({ id }) => id),
    );
    const pending = sent.filter(({ id }) => !answered.has(id));
    const outcomes = pending.length === 0 ? [] : await this.env.SHARED_SPACE.getByName('shared').renameDocuments(space, pending);
    this.mutate((tx) => {
      if (tx.select().from(requestPosition).all()[0]?.position !== from) return;
      for (const outcome of outcomes) tx.upsert(requestResult, outcome);
      tx.upsert(requestPosition, { id: 1, position: next });
    });
  }
```

如果对象在这两次调用之间停止，之后的一次导出会再次发送同样的请求，共享空间返回它记录的结果。

## 4. 应用

用一个新的 id（比如 UUID）插入请求，并读取它的结果：

```ts
  return (id: string, documentID: string, title: string) =>
    write(async (tx) => tx.insert(request).values({ id, document_id: documentID, title }));
```

```ts
export function useRequestResult(id: string) {
  return useQuery((db) => db.select().from(requestResult).where(eq(requestResult.id, id)));
}
```

## 时机与限制

- 请求随空间的导出到达共享空间，大约在上传后 60 秒（`exportDelay`）；这个导出器失败后退避期间会更晚，最长一小时。`exportDelay` 作用于这个空间的每个导出器。
- 请求没有保证的顺序，即使是同一个用户的：完整导出按主键顺序发送行。让每条请求各自独立。
- 插入请求后不要再修改它。导出器发送一行的当前值，所以在发送之前修改会改变请求，在那之前删除它会取消请求。
- 私有空间和共享空间分别同步：结果可能先于共享数据的改动到达设备。
- 保留 `answered_request` 的行。一条请求可能在没有结果的情况下回来，比如私有空间经过 `restoreSpace` 之后，或者某台设备再次上传它，共享空间随后会再次应用它。
- 要删除旧请求，在私有空间的一次服务端写入中把每条请求连同它的结果一起删除。保留请求而没有结果时，下一次完整导出会再次发送它。
- 对共享空间执行 `restoreSpace` 会回滚它的改动，而私有空间保留着结果。
- `eraseSpace` 之后，自己删除共享空间中这个用户在 `answered_request` 和 `team_member` 中的行。
- 每批结果都是私有空间的一次写入，所以这个空间的每个导出器会再运行一次。
