import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// Each gate configuration states in its header how pnpm model runs it and for how long, so a run can be estimated before it starts;
// model.ts reads a random walk's duration from the same line.
const dir = join(import.meta.dirname, '../../model');
const stated = /^\\\* Gate mode: (exhaustive search, (~[\d.]+ (min|s)|< 1 min) \([\d,]+ states\)|random walk for \d+s\b)/m;

test('every gate configuration states its mode and duration in its header', () => {
  const unstated = readdirSync(dir).filter((file) => /^MC\w+\.cfg$/.test(file) && !stated.test(readFileSync(join(dir, file), 'utf8')));
  expect(unstated).toEqual([]);
});
