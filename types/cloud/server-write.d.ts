import type { Value } from '../protocol/messages.ts';
import type { Query } from '../sqlite/storage.ts';
import type { Changed, Readback, Rows } from '../tables/rows.ts';
import { type Database, type Transaction } from './transaction.ts';
/** Bucket calculation hooks during write execution: before computes current buckets for a row, readback computes pre-delete buckets from deleted columns. */
type BucketsBefore = {
    before: (table: string, key: Record<string, Value>) => string[];
    readback: Readback;
};
type Context = {
    db: Database;
    query: Query;
    rows: Rows;
    bucketsBefore: BucketsBefore | undefined;
};
export declare function writeOnServer({ db, query, rows, bucketsBefore }: Context, write: (tx: Transaction) => void, changed: Changed): void;
export {};
//# sourceMappingURL=server-write.d.ts.map