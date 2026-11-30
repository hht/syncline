import { isRecord } from '../protocol/parse.ts';
import { readsElsewhere } from '../sqlite/sql.ts';

// Which bucket rules Syncline accepts: their shape, names, filter text, and bucket columns against a shared space's synced tables.
// What it must not know: which buckets a row is in, how a filter runs in SQLite, or what a subscription holds.

/** Table definition within a rule: `where` is a static SQL filter using only columns from this table (all rows if omitted), and `by` lists bucket columns matching rule parameter order (unpartitioned if omitted). */
type BucketTable = { where?: string; by?: string[] };
/** Bucket rules: rule name -> table name -> which rows enter buckets under this rule. */
export type BucketRules = Record<string, Record<string, BucketTable>>;

export type ColumnType = 'integer' | 'real' | 'text';
/** Validated table entry within a rule. */
export type Member = { where: string | undefined; by: string[] };
export type Rule = { types: ColumnType[]; tables: Map<string, Member> };

/** Validates a single bucket rule across tables; `columns` maps synced table names to their column storage types. */
export function parseRule(name: string, members: Record<string, BucketTable>, columns: Map<string, Map<string, ColumnType>>): Rule {
  if (name === '') throw new Error('Bucket rule name must not be empty. Provide a non-empty name.');
  // The name is written into SQL text and index names, which a NUL would end and a lone surrogate would change.
  if (name.includes('\0') || !name.isWellFormed())
    throw new Error(`Bucket rule name must be text without a NUL or a lone surrogate: ${JSON.stringify(name)}`);
  if (!isRecord(members)) throw new TypeError(`Bucket rule "${name}" must be a record of tables`);
  let types: ColumnType[] | undefined;
  const tables = new Map<string, Member>();
  for (const [table, member] of Object.entries(members)) {
    const { where, by = [] } = memberOf(name, table, member);
    const these = typesOf(name, table, by, where, columns.get(table));
    if (types && types.join() !== these.join())
      throw new Error(
        `Bucket rule "${name}" has mismatched bucket columns across tables: table "${table}" has (${these.join(', ') || 'none'}) while other tables have (${types.join(', ') || 'none'}). Use identical bucket column counts and types.`,
      );
    types = these;
    tables.set(table, { where, by });
  }
  if (!types) throw new Error(`Bucket rule "${name}" contains no tables. Include at least one table.`);
  return { types, tables };
}

/**
 * Returns a table of a rule as given, throwing unless it holds only where, text written into SQL (which a NUL would end and a lone
 * surrogate would change), and by, column names: a misspelled where would put every row in the bucket.
 */
function memberOf(name: string, table: string, member: unknown): BucketTable {
  const fail = (rule: string) => {
    throw new TypeError(`Bucket rule "${name}" table "${table}" ${rule}`);
  };
  if (!isRecord(member)) fail('must be a record holding where and by');
  const { where, by, ...rest } = member as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`holds ${Object.keys(rest).join(', ')}: only where and by are allowed`);
  if (where !== undefined && !(typeof where === 'string' && where.trim() !== '' && !where.includes('\0') && where.isWellFormed()))
    fail('where must be SQL text without a NUL or a lone surrogate');
  if (by !== undefined && !(Array.isArray(by) && by.every((column) => typeof column === 'string')))
    fail('by must be an array of column names');
  return member as BucketTable;
}

/** Validates and resolves bucket column types for a table within a rule: table must be synced, bucket columns must exist, and filter must not contain subqueries. */
function typesOf(name: string, table: string, by: string[], where: string | undefined, known: Map<string, ColumnType> | undefined) {
  if (!known) throw new Error(`Bucket rule "${name}" table "${table}" is not a synced table in the shared space`);
  const elsewhere = where === undefined ? undefined : readsElsewhere(where);
  if (elsewhere) throw new Error(`Bucket rule "${name}" filter on "${table}" ${elsewhere}: "${where}"`);
  if (new Set(by).size < by.length) throw new Error(`Bucket rule "${name}" names a bucket column of "${table}" twice`);
  return by.map((column) => {
    const type = known.get(column);
    if (!type) throw new Error(`Bucket rule "${name}" bucket column "${table}.${column}" does not exist`);
    // Real numbers compare ambiguously across string representations and SQLite versions; bucket columns accept only integer and text.
    if (type === 'real')
      throw new Error(`Bucket rule "${name}" bucket column "${table}.${column}" is real: bucket columns must be integer or text`);
    return type;
  });
}
