import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { snapshot } from './staged.ts';

/** A git working tree with `a.ts` and `b.ts` committed, with `run` running git in it. */
function twoFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'staged-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['init', '-q']);
  for (const name of ['a.ts', 'b.ts']) writeFileSync(join(dir, name), 'committed');
  run(['add', '.']);
  run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  return { dir, run };
}

/** The snapshot of `dir`'s index as git's environment `env` names it: its files, and what `git diff HEAD` lists there. */
function taken(dir: string, env: Record<string, string> = {}) {
  // Stubbed rather than replacing process.env: since Node 26.11 a child spawned without `env` inherits the process's real environment,
  // not the object process.env holds. Only the snapshot sees `env`: its own commands run without git's environment, as the hook runs them
  // @see https://github.com/nodejs/node/commit/a0e7141ffca44f6652d21240d01479e969b6c490
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  let made: ReturnType<typeof snapshot>;
  try {
    made = snapshot(dir);
  } finally {
    vi.unstubAllEnvs();
  }
  const { dir: copy, remove } = made;
  onTestFinished(() => {
    remove();
  });
  const read = (name: string) => (existsSync(join(copy, name)) ? readFileSync(join(copy, name), 'utf8') : undefined);
  const changed = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: copy, encoding: 'utf8' }).split('\n').filter(Boolean);
  return { a: read('a.ts'), b: read('b.ts'), untracked: read('new.ts'), changed };
}

test('a snapshot holds the index: staged changes, without unstaged changes or untracked files, leaving the repository as it was', () => {
  const { dir, run } = twoFiles();
  writeFileSync(join(dir, 'a.ts'), 'staged');
  run(['add', 'a.ts']);
  writeFileSync(join(dir, 'a.ts'), 'unstaged');
  writeFileSync(join(dir, 'b.ts'), 'unstaged');
  writeFileSync(join(dir, 'new.ts'), 'untracked');
  const status = run(['status', '--porcelain']);
  expect(taken(dir)).toEqual({ a: 'staged', b: 'committed', untracked: undefined, changed: ['a.ts'] });
  expect(run(['status', '--porcelain'])).toBe(status);
});

test('a snapshot holds the index a hook is named, as a commit of given paths has, and writes no other index', () => {
  const { dir, run } = twoFiles();
  const index = join(dir, '.git', 'partial-index');
  execFileSync('cp', [join(dir, '.git', 'index'), index]);
  writeFileSync(join(dir, 'b.ts'), 'committed by path');
  run(['add', 'b.ts'], { GIT_INDEX_FILE: index });
  const main = readFileSync(join(dir, '.git', 'index'));
  expect(taken(dir, { GIT_INDEX_FILE: index })).toEqual({
    a: 'committed',
    b: 'committed by path',
    untracked: undefined,
    changed: ['b.ts'],
  });
  expect(readFileSync(join(dir, '.git', 'index'))).toEqual(main);
});

test("a snapshot removes those of runs that ended without removing theirs, locked or not, and keeps the repository's other worktrees", () => {
  const { dir, run } = twoFiles();
  const killed = realpathSync(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const { snapshot } = await import(process.argv[1]); console.log(snapshot(process.argv[2]).dir);',
        join(import.meta.dirname, 'staged.ts'),
        dir,
      ],
      { encoding: 'utf8' },
    ).trim(),
  );
  onTestFinished(() => rmSync(killed, { recursive: true, force: true }));
  // As git leaves a worktree whose checkout was killed midway
  run(['worktree', 'lock', '--reason', 'initializing', killed]);
  const moved = realpathSync(mkdtempSync(join(tmpdir(), 'moved-')));
  onTestFinished(() => rmSync(`${moved}-elsewhere`, { recursive: true, force: true }));
  run(['worktree', 'add', '--detach', '--quiet', join(moved, 'tree'), 'HEAD']);
  execFileSync('mv', [moved, `${moved}-elsewhere`]);
  taken(dir);
  const listed = [...run(['worktree', 'list', '--porcelain']).matchAll(/^worktree (.*)$/gm)].map(([, path]) => path);
  expect([existsSync(killed), listed.includes(killed), listed.includes(join(moved, 'tree'))]).toEqual([false, false, true]);
});
