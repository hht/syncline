/** Table definition within a rule: `where` is a static SQL filter using only columns from this table (all rows if omitted), and `by` lists bucket columns matching rule parameter order (unpartitioned if omitted). */
type BucketTable = {
    where?: string;
    by?: string[];
};
/** Bucket rules: rule name -> table name -> which rows enter buckets under this rule. */
export type BucketRules = Record<string, Record<string, BucketTable>>;
export type ColumnType = 'integer' | 'real' | 'text';
/** Validated table entry within a rule. */
export type Member = {
    where: string | undefined;
    by: string[];
};
export type Rule = {
    types: ColumnType[];
    tables: Map<string, Member>;
};
/** Validates a single bucket rule across tables; `columns` maps synced table names to their column storage types. */
export declare function parseRule(name: string, members: Record<string, BucketTable>, columns: Map<string, Map<string, ColumnType>>): Rule;
export {};
//# sourceMappingURL=rules.d.ts.map