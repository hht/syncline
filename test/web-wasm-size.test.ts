import { statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// Every web app using Syncline downloads this file before its first query; the budget sits about 2% above its size when set, so
// ordinary Rust changes pass and a new dependency or feature that grows it noticeably surfaces for review. The wasm gate of pnpm check
// builds it before the tests run.
const budget = 2_100_000;

test('the web wasm stays within its size budget', () => {
  const { size } = statSync(join(import.meta.dirname, '../rust/target/web/syncline_wasm_bg.wasm'));
  expect(size).toBeLessThanOrEqual(budget);
});
