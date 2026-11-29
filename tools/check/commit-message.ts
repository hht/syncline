const subject = /^(feat|fix|change|refactor|test|docs|deps|chore): \S/;
const han = /\p{Script=Han}/u;
const scissors = '# ------------------------ >8 ------------------------';
/**
 * Files that state what is required or decide what counts as passing: models, proofs, gates with their scripts, thresholds, and patches,
 * CI, and agent rules (docs/internals/method.md). A directory ends with a slash.
 */
const protectedPaths = [
  'model/',
  'proofs/',
  'docs/internals/model-mutations.md',
  'tools/check/',
  'tools/dev/',
  'vitest.config.ts',
  'vitest.workerd.config.ts',
  'examples/cloudflare/vitest.config.ts',
  'package.json',
  'pnpm-workspace.yaml',
  'patches/',
  'lefthook.yml',
  '.github/',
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
  '.claude/skills/',
];

/**
 * Returns why the message is rejected; git's `#` hint lines are not part of the message. Each protected file among `changed` (paths
 * relative to the repository root) must be named in the body below the summary, so its change and reason stay in the history where a reviewer sees them.
 */
export function checkCommitMessage(message: string, changed: readonly string[] = []): string[] {
  // `git commit -v` appends the diff below the scissors line; it is not part of the message
  const [body = ''] = message.split(scissors);
  const lines = body.split('\n').filter((line) => !line.startsWith('#'));
  const [first = '', second] = lines;
  // Whole paths only, so naming examples/cloudflare/vitest.config.ts does not name vitest.config.ts; a sentence may end right after a path.
  const named = new Set(lines.slice(1).flatMap((line) => line.split(/[\s,;:()`'"]+/).map((word) => word.replace(/\.$/, ''))));
  const unnamed = changed.filter(
    (path) => protectedPaths.some((guarded) => (guarded.endsWith('/') ? path.startsWith(guarded) : path === guarded)) && !named.has(path),
  );
  return [
    ...(subject.test(first) ? [] : ['first line must be <type>: <summary>, type is one of feat fix change refactor test docs deps chore']),
    ...(first.endsWith('.') ? ['summary must not end with a period'] : []),
    ...(lines.some((line) => han.test(line)) ? ['message must be in English'] : []),
    ...(second ? ['first line must be followed by a blank line'] : []),
    ...(unnamed.length > 0 ? [`message must name each protected file changed and why: ${unnamed.join(', ')}`] : []),
  ];
}
