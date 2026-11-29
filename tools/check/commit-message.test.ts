import { expect, test } from 'vitest';
import { checkCommitMessage } from './commit-message.ts';

test('accepts a well-formed message', () => {
  expect(
    checkCommitMessage(`feat: add gates

- forbidden words

Co-Authored-By: Claude <noreply@anthropic.com>
# git hint lines are not part of the message: \u4e2d\u6587`),
  ).toEqual([]);
});

test('rejects a wrong type, missing summary, trailing period, Chinese text and missing blank line', () => {
  expect(checkCommitMessage('\u65b0\u589e: \u5efa\u7acb\u95e8\u7981')).toEqual([
    'first line must be <type>: <summary>, type is one of feat fix change refactor test docs deps chore',
    'message must be in English',
  ]);
  expect(checkCommitMessage('feature: add gates')).toHaveLength(1);
  expect(checkCommitMessage('feat:add gates')).toHaveLength(1);
  expect(checkCommitMessage('feat(core): add gates')).toHaveLength(1);
  expect(checkCommitMessage('feat!: add gates')).toHaveLength(1);
  expect(checkCommitMessage('feat: add gates.')).toEqual(['summary must not end with a period']);
  expect(checkCommitMessage('feat: add gates\n\n- \u7981\u7528\u8bcd')).toEqual(['message must be in English']);
  expect(checkCommitMessage('feat: add gates\n- body right after')).toEqual(['first line must be followed by a blank line']);
});

test('ignores the diff that `git commit -v` appends below the scissors line', () => {
  expect(
    checkCommitMessage(`fix: keep rows

# ------------------------ >8 ------------------------
# Do not modify or remove the line above.
diff --git a/a.ts b/a.ts
-// \u65e7
+// \u65b0`),
  ).toEqual([]);
});

test('requires the message to name each protected file the commit changes', () => {
  const changed = ['src/cloud/held.ts', 'biome.jsonc', 'model/MCPrivate.cfg', 'tools/check/gates.ts'];
  expect(checkCommitMessage('chore: lint more', changed)).toEqual([
    'message must name each protected file changed and why: biome.jsonc, model/MCPrivate.cfg, tools/check/gates.ts',
  ]);
  expect(checkCommitMessage('chore: lint more\n\n- biome.jsonc: add a rule\n- tools/check/gates.ts: add a gate', changed)).toEqual([
    'message must name each protected file changed and why: model/MCPrivate.cfg',
  ]);
  expect(checkCommitMessage('chore: lint more\n\n- biome.jsonc, model/MCPrivate.cfg, and tools/check/gates.ts: reasons', changed)).toEqual(
    [],
  );
  // A path counts only whole, wherever punctuation or a sentence's end sits around it.
  expect(
    checkCommitMessage('chore: x\n\n- examples/cloudflare/vitest.config.ts: why', [
      'vitest.config.ts',
      'examples/cloudflare/vitest.config.ts',
    ]),
  ).toEqual(['message must name each protected file changed and why: vitest.config.ts']);
  expect(checkCommitMessage('chore: x\n\nLeaves examples/cloudflare/package.json alone.', ['package.json'])).toHaveLength(1);
  expect(
    checkCommitMessage('chore: x\n\nTests with (`vitest.workerd.config.ts`), changes package.json.', [
      'vitest.workerd.config.ts',
      'package.json',
    ]),
  ).toEqual([]);
  // A name only in the summary, in git's hint lines, or below the scissors line is not in the body.
  expect(checkCommitMessage('chore: tune biome.jsonc', ['biome.jsonc'])).toHaveLength(1);
  expect(
    checkCommitMessage(`fix: keep rows\n# biome.jsonc\n# ------------------------ >8 ------------------------\nbiome.jsonc`, [
      'biome.jsonc',
    ]),
  ).toHaveLength(1);
});

test('treats only the listed paths as protected', () => {
  const unprotected = [
    'src/cloud/held.ts',
    'test/simulation.test.ts',
    'examples/cloudflare/package.json',
    'rust/core/Cargo.toml',
    'modeling.md',
    'docs/internals/adr.md',
    'pnpm-lock.yaml',
  ];
  expect(checkCommitMessage('fix: keep rows', unprotected)).toEqual([]);
  const protectedPaths = [
    'model/Sync.tla',
    'proofs/Scan.lean',
    'docs/internals/model-mutations.md',
    'tools/check/coverage.ts',
    'tools/dev/model.ts',
    'vitest.config.ts',
    'vitest.workerd.config.ts',
    'examples/cloudflare/vitest.config.ts',
    'package.json',
    'pnpm-workspace.yaml',
    'patches/drizzle-orm.patch',
    'lefthook.yml',
    '.github/workflows/ci.yml',
    '.dependency-cruiser.json',
    '.jscpd.json',
    'biome.jsonc',
    'knip.jsonc',
    'rust/Cargo.toml',
    'rust/clippy.toml',
    'rust/rustfmt.toml',
    'tsconfig.json',
    'tsconfig.base.json',
    'tsconfig.cloudflare.json',
    'tsconfig.workers.json',
    'AGENTS.md',
    '.claude/skills/tdd/SKILL.md',
  ];
  for (const path of protectedPaths) expect(checkCommitMessage('fix: keep rows', [path]), path).toHaveLength(1);
});
