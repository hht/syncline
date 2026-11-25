import { type Query, valueChars } from './storage.ts';

/**
 * Shared SQL building helpers.
 * Identifiers (table, column, index names) are escaped via quote; string literals via literal.
 * Provides parameterized key predicates, batched IN clauses via json_each, row byte length expressions, and schema introspection, and
 * reads integrators' conditions: whether they read another table, and their canonical spelling.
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

/** Generates a SQL expression summing `octet_length` across specified columns. */
export const sizedBy = (columns: readonly string[]) => columns.map((column) => `ifnull(octet_length(${quote(column)}), 0)`).join(' + ');

/**
 * Generates batched SQL IN predicates matching composite column values using json_each.
 * Batches row values into JSON parameters bounded by valueChars to stay within SQL parameter and value limits.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export function among(columns: string[], rows: Record<string, unknown>[]) {
  const condition = `(${quoteAll(columns)}) IN (SELECT ${columns.map((_, index) => `json_extract(value, '$[${index}]')`).join(', ')} FROM json_each(?))`;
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

/** Conservative condition normalization: collapses whitespace outside string literals and lowercases SQL tokens; identical semantics avoid marking rules changed. */
export const normalized = (condition: string) =>
  condition
    .split(/('(?:[^']|'')*')/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/\s+/g, ' ').toLowerCase()))
    .join('')
    .trim();
