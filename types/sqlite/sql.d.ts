import { type Query, type Storage } from './storage.ts';
/**
 * Shared SQL building helpers.
 * Identifiers (table, column, index names) are escaped via quote; string literals via literal.
 * Provides parameterized key predicates, batched IN clauses via json_each, row byte length expressions, and schema introspection, and
 * reads integrators' conditions: whether they read another table, whether an index can run them, and their canonical spelling.
 * @see https://sqlite.org/lang_keywords.html
 */
/** Quotes an identifier in double quotes, escaping embedded quotes by doubling them. */
export declare const quote: (name: string) => string;
/** Folds ASCII case, as SQLite does when comparing table and column names. */
export declare const foldCase: (name: string) => string;
/** Quotes a list of identifiers and joins them with commas. */
export declare const quoteAll: (names: readonly string[]) => string;
/** Generates a WHERE key clause matching columns to positional parameters: `"col" = ? AND ...`. */
export declare const whereKey: (columns: readonly string[]) => string;
/** Quotes a string literal in single quotes, escaping embedded quotes by doubling them. */
export declare const literal: (text: string) => string;
/** Queries table columns via `PRAGMA table_info`. */
export declare const tableColumns: (query: Query, table: string) => Record<string, unknown>[];
/**
 * Generates a SQL expression summing `octet_length` across specified columns, a balanced tree of additions, so a table of 100 columns
 * stays within the expression depth of 100 Durable Object SQL sets, which a chain of 100 additions passes.
 * Laws: gives what the chain gives, for 1 to 100 columns; throws for none, which no table has.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.c%2B%2B#L1478-L1499 (SQLITE_LIMIT_EXPR_DEPTH)
 */
export declare function sizedBy(columns: readonly string[]): string;
/**
 * Generates batched SQL IN predicates matching composite column values using json_each.
 * Batches row values into JSON parameters bounded by valueChars to stay within SQL parameter and value limits.
 * Laws: the batches' arrays, concatenated, hold each row's values once, in order; no batch is empty; a batch's values joined by commas
 * span at most valueChars characters unless it holds a single longer value; a batch ends only where the next value would cross that.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare function among(columns: string[], rows: Record<string, unknown>[]): [string, string][];
/**
 * How a condition reads another table, if it does: a subquery (select), or IN followed by a table name rather than a parenthesized list.
 * Literals and comments become a space and quoted identifiers a name, keeping the words on either side apart as they did (select"a"from).
 */
export declare function readsElsewhere(condition: string): "contains a subquery" | "reads another table through IN" | undefined;
/**
 * The words a condition writes in double quotes, unescaped, skipping those inside string literals and comments and those before a dot,
 * which qualify a name. SQLite reads any other such word naming no column as text, and Durable Object SQL keeps that on.
 * Laws: a quoted name followed by anything but a dot comes back as written; one followed by a dot, or inside a string literal or a
 * comment, never comes back. A comment or a byte order mark between a name and its dot is not seen through, so that name comes back.
 * @see https://sqlite.org/quirks.html#double_quoted_string_literals_are_accepted
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/build/BUILD.sqlite3 (no SQLITE_DQS)
 */
export declare const doubleQuoted: (condition: string) => string[];
/**
 * Conservative condition normalization, so text SQLite reads the same does not mark rules changed: comments become a space, then
 * whitespace outside quotes collapses and ASCII letters outside string literals are lowercased (quoted identifiers too, as SQLite matches
 * them ignoring ASCII case only). Only space, tab, LF, FF, and CR collapse: a byte order mark, which SQLite reads as a space where a
 * token starts and otherwise as part of the token it follows, stays as written, so an edit to one counts as a change.
 * Idempotent; text differing in a string literal, in a quoted identifier's whitespace, in a character past ASCII, or in what a comment
 * hides or where it ends, stays different.
 * @see https://github.com/sqlite/sqlite/blob/version-3.51.0/src/tokenize.c (CC_SPACE, CC_ID, CC_BOM)
 */
export declare const normalized: (condition: string) => string;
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
export declare function tryIndex(storage: Storage, table: string, columns: string[], where: string): void;
//# sourceMappingURL=sql.d.ts.map