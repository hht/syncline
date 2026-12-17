import { type Query, queryOf, type Storage, valueChars } from './storage.ts';

/**
 * Shared SQL building helpers.
 * Identifiers (table, column, index names) are escaped via quote; string literals via literal.
 * Provides parameterized key predicates, batched IN clauses via json_each, row byte length expressions, and schema introspection, and
 * reads integrators' conditions: whether they read another table, whether an index can run them, and their canonical spelling.
 * @see https://sqlite.org/lang_keywords.html
 */

/** Quotes an identifier in double quotes, escaping embedded quotes by doubling them. */
export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Folds ASCII case, as SQLite does when comparing table and column names. */
export const foldCase = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Quotes a list of identifiers and joins them with commas. */
export const quoteAll = (names: readonly string[]) => names.map(quote).join(', ');

/** Generates a WHERE key clause matching columns to positional parameters: `"col" = ? AND ...`. */
export const whereKey = (columns: readonly string[]) => columns.map((column) => `${quote(column)} = ?`).join(' AND ');

/** Quotes a string literal in single quotes, escaping embedded quotes by doubling them. */
export const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Queries table columns via `PRAGMA table_info`. */
export const tableColumns = (query: Query, table: string) => query(`PRAGMA table_info(${quote(table)})`);

/**
 * Generates a SQL expression summing `octet_length` across specified columns, a balanced tree of additions, so a table of 100 columns
 * stays within the expression depth of 100 Durable Object SQL sets, which a chain of 100 additions passes.
 * Laws: gives what the chain gives, for 1 to 100 columns; throws for none, which no table has.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.c%2B%2B#L1478-L1499 (SQLITE_LIMIT_EXPR_DEPTH)
 */
export function sizedBy(columns: readonly string[]): string {
  if (columns.length === 0) throw new Error('sizedBy needs a column');
  if (columns.length === 1) return `ifnull(octet_length(${quote(columns[0] as string)}), 0)`;
  const half = Math.ceil(columns.length / 2);
  return `(${sizedBy(columns.slice(0, half))}) + (${sizedBy(columns.slice(half))})`;
}

/**
 * Generates batched SQL IN predicates matching composite column values using json_each.
 * Batches row values into JSON parameters bounded by valueChars to stay within SQL parameter and value limits.
 * Laws: the batches' arrays, concatenated, hold each row's values once, in order; no batch is empty; a batch's values joined by commas
 * span at most valueChars characters unless it holds a single longer value; a batch ends only where the next value would cross that.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export function among(columns: string[], rows: Record<string, unknown>[]) {
  // Matches byte for byte, as keys compare, whatever collation a column has: a referencing column of a table the app or the integrator
  // created may have another. One column takes the collation on the left: with it only on the right, which SQLite documents as deciding
  // too, SQLite 3.53.4, 3.54.1, and Durable Object SQL compare by the column's when an index on it serves the lookup. Several take it on
  // the right, each pair comparing as `x = y` does: on the left, SQLite uses no index on the columns.
  // @see https://sqlite.org/datatype3.html#assigning_collating_sequences_from_sql
  const several = columns.length > 1;
  const left = several ? `(${quoteAll(columns)})` : `${quoteAll(columns)} COLLATE BINARY`;
  const right = columns.map((_, index) => `json_extract(value, '$[${index}]')${several ? ' COLLATE BINARY' : ''}`);
  const condition = `${left} IN (SELECT ${right.join(', ')} FROM json_each(?))`;
  const batches: [string, string][] = [];
  let part: string[] = [];
  let size = 0;
  for (const row of rows) {
    const value = JSON.stringify(columns.map((column) => row[column]));
    if (part.length > 0 && size + value.length > valueChars) {
      batches.push([condition, `[${part.join(',')}]`]);
      part = [];
      size = 0;
    }
    part.push(value);
    size += value.length + 1;
  }
  if (part.length > 0) batches.push([condition, `[${part.join(',')}]`]);
  return batches;
}

/**
 * String literals, quoted identifiers, and comments, as SQLite's tokenizer reads them: matched from the left, so a quote inside a comment
 * opens no string; a comment runs to its end or the input's.
 * @see https://sqlite.org/lang_comment.html
 * @see https://sqlite.org/lang_keywords.html (quoted identifiers)
 */
const quoted = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*/g;

/**
 * How a condition reads another table, if it does: a subquery (select), or IN followed by a table name rather than a parenthesized list.
 * Literals and comments become a space and quoted identifiers a name, keeping the words on either side apart as they did (select"a"from).
 */
export function readsElsewhere(condition: string) {
  const bare = condition.replace(quoted, (token) => (/^["`[]/.test(token) ? ' _ ' : ' '));
  // SQLite counts $ and every character past ASCII as part of a name, which \b does not.
  if (/(?<![\w$\u0080-\uffff])select(?![\w$\u0080-\uffff])/i.test(bare)) return 'contains a subquery';
  if (/(?<![\w$\u0080-\uffff])in(?![\w$\u0080-\uffff])\s*(?![\s(])/i.test(bare)) return 'reads another table through IN';
  return undefined;
}

/**
 * The words a condition writes in double quotes, unescaped, skipping those inside string literals and comments and those before a dot,
 * which qualify a name. SQLite reads any other such word naming no column as text, and Durable Object SQL keeps that on.
 * Laws: a quoted name followed by anything but a dot comes back as written; one followed by a dot, or inside a string literal or a
 * comment, never comes back. A comment or a byte order mark between a name and its dot is not seen through, so that name comes back.
 * @see https://sqlite.org/quirks.html#double_quoted_string_literals_are_accepted
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/build/BUILD.sqlite3 (no SQLITE_DQS)
 */
export const doubleQuoted = (condition: string) =>
  [...condition.matchAll(quoted)]
    .filter(({ 0: token, index }) => token.startsWith('"') && !/^[ \t\n\f\r]*\./.test(condition.slice(index + token.length)))
    .map(({ 0: token }) => token.slice(1, -1).replaceAll('""', '"'));

/** `quoted` capturing each token, so splitting by it puts the tokens at odd indexes. */
const tokens = new RegExp(`(${quoted.source})`);

/**
 * Conservative condition normalization, so text SQLite reads the same does not mark rules changed: comments become a space, then
 * whitespace outside quotes collapses and ASCII letters outside string literals are lowercased (quoted identifiers too, as SQLite matches
 * them ignoring ASCII case only). Only space, tab, LF, FF, and CR collapse: a byte order mark, which SQLite reads as a space where a
 * token starts and otherwise as part of the token it follows, stays as written, so an edit to one counts as a change.
 * Idempotent; text differing in a string literal, in a quoted identifier's whitespace, in a character past ASCII, or in what a comment
 * hides or where it ends, stays different.
 * @see https://github.com/sqlite/sqlite/blob/version-3.51.0/src/tokenize.c (CC_SPACE, CC_ID, CC_BOM)
 */
export const normalized = (condition: string) =>
  condition
    .split(tokens)
    .map((part, index) => (index % 2 === 1 && /^(?:--|\/\*)/.test(part) ? ' ' : part))
    .join('')
    .split(tokens)
    .map((part, index) => (index % 2 === 0 ? foldCase(part.replace(/[ \t\n\f\r]+/g, ' ')) : part.startsWith("'") ? part : foldCase(part)))
    .join('')
    .replace(/^ | $/g, '');

/**
 * Builds an index on `columns` filtered by `where` over a copy of `table`'s columns taking a row of nulls, then rolls back, throwing what
 * SQLite throws there that a compiled query does not: an index refuses functions whose result changes between calls (`random()`,
 * `date('now')`), and limits such as the 50 bytes of a LIKE pattern apply only to a row evaluated. Unchecked: a part of `where` the row
 * of nulls skips, past a condition it fails, and failures depending on a row's values. Refused also: such a function past a condition
 * only the row of nulls passes, which no stored row may reach. Refused too, whatever `where` holds: storage holding a view or trigger that
 * fails to resolve, since renaming a table parses every one (Durable Object SQL keeps legacy_alter_table off).
 * @see https://sqlite.org/deterministic.html
 * @see https://sqlite.org/partialindex.html
 * @see https://sqlite.org/lang_altertable.html (RENAME TO)
 */
export function tryIndex(storage: Storage, table: string, columns: string[], where: string) {
  const query = queryOf(storage);
  const done = new Error('Rolled back');
  try {
    storage.transactionSync(() => {
      // The copy takes the table's name, so a filter naming columns through the table reads the copy's; Durable Object SQL refuses
      // temporary tables, so the table steps aside under another name until the rollback.
      query(`ALTER TABLE ${quote(table)} RENAME TO "_syncline_probe"`);
      query(`CREATE TABLE ${quote(table)} AS SELECT * FROM "_syncline_probe" LIMIT 0`);
      query(`CREATE INDEX "_syncline_probe_index" ON ${quote(table)} (${quoteAll(columns)}) WHERE ${where}`);
      query(`INSERT INTO ${quote(table)} DEFAULT VALUES`);
      throw done;
    });
  } catch (error) {
    if (error !== done) throw error;
  }
}
