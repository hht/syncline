// What the proofs about pulls take as given of a space's records (Space.Sound and Evolves in proofs/Thm/Pull/Right.lean), as checks of a real
// space's.

/** A space as Pull.ChunkInput takes it, its lists not yet nested. */
export type PullSpace = {
  tables: number;
  size: number;
  /** Table, key, value, and buckets. */
  rows: [number, number, number, number[]][];
  synced: number[];
  covers: [number, number][];
  since: number[];
  /** Per commit, table, key or null for a table that left, and buckets. */
  commits: [number, number | null, number[]][][];
};

const coversOf = (space: PullSpace, table: number) => space.covers.filter(([of]) => of === table).map(([, bucket]) => bucket);
const sinceOf = (space: PullSpace, table: number) => space.since[table] as number;

function soundness(space: PullSpace): string[] {
  const late = space.synced
    .filter((table) => sinceOf(space, table) > space.commits.length)
    .map((table) => `table ${table} enters past the head`);
  const uncovered = space.rows
    .filter(([table, , , own]) => space.synced.includes(table) && own.some((bucket) => !coversOf(space, table).includes(bucket)))
    .map(([table, key]) => `row ${table}/${key} is in a bucket not covering its table`);
  const back = space.commits.flatMap((entries, index) =>
    entries
      .filter(([table, key]) => key === null && space.synced.includes(table) && index + 1 >= sinceOf(space, table))
      .map(([table]) => `table ${table} left at ${index + 1}, not before it entered`),
  );
  return [...late, ...uncovered, ...back];
}

/** A table that stays in sync: its rules as before, and each row changed named by an entry for each bucket it was or is in. */
function staying(before: PullSpace, after: PullSpace, table: number): string[] {
  const same = (of: (space: PullSpace) => unknown) => JSON.stringify(of(before)) === JSON.stringify(of(after));
  const fresh = after.commits.slice(before.commits.length).flat();
  const rowIn = (space: PullSpace, key: number) => space.rows.find(([of, id]) => of === table && id === key);
  const unnamed = Array.from({ length: after.size }, (_, key) => key)
    .filter((key) => !same((space) => rowIn(space, key)))
    .filter((key) => {
      const named = fresh.filter(([of, id]) => of === table && id === key).flatMap(([, , own]) => own);
      return [before, after].some((space) => rowIn(space, key)?.[3].some((bucket) => !named.includes(bucket)));
    });
  return [
    ...(before.synced.includes(table) ? [] : [`table ${table} is in sync without entering`]),
    ...(same((space) => [sinceOf(space, table), coversOf(space, table)]) ? [] : [`table ${table} changed rules without entering`]),
    ...unnamed.map((key) => `row ${table}/${key} changed unnamed`),
  ];
}

/** What of the premises does not hold of a space, or of a write or deployment that took it from `before` to `after`. */
export function broken(before: PullSpace, after: PullSpace): string[] {
  const head = before.commits.length;
  const fresh = after.commits.slice(head).flat();
  const kept = JSON.stringify(after.commits.slice(0, head)) === JSON.stringify(before.commits);
  const left = before.synced.filter((table) => !after.synced.includes(table) && !fresh.some(([of, key]) => of === table && key === null));
  return [
    ...soundness(after),
    ...(kept ? [] : ['a commit is lost or changed']),
    ...left.map((table) => `table ${table} left unnamed`),
    ...after.synced.filter((table) => sinceOf(after, table) <= head).flatMap((table) => staying(before, after, table)),
  ];
}
