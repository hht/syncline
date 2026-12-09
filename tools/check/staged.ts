import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Checks what a commit holds: its index, in a worktree of its own, rather than the working tree, whose untracked files and unstaged
// changes the commit leaves out. The pre-commit hook runs it (lefthook.yml).
// What it must not know: which gates run (check.ts).

/** The environment without git's, which in a hook names the repository's index, for commands the snapshot runs. */
const outside = () => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return env;
};

/** Whether no process has the id `pid`. */
const ended = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

/**
 * A worktree of `root` at HEAD whose index and files hold `root`'s index, as git's environment names it: `git diff HEAD` there lists
 * what a commit of that index changes. `remove` deletes the worktree; the snapshots of processes that ended without it go first.
 */
export function snapshot(root: string) {
  const tree = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: outside(), encoding: 'utf8' });
  // A run killed by the hook's timeout or an interrupt skips its `finally`, leaving its snapshot registered, and locked if killed during
  // its checkout (hence forced twice); its process has ended
  for (const [, path, pid] of git(root, 'worktree', 'list', '--porcelain').matchAll(/^worktree (.*\/syncline-staged-(\d+)-[^/\n]*)$/gm))
    if (path && ended(Number(pid))) git(root, 'worktree', 'remove', '--force', '--force', path);
  const dir = mkdtempSync(join(tmpdir(), `syncline-staged-${process.pid}-`));
  git(root, 'worktree', 'add', '--detach', '--quiet', dir, 'HEAD');
  git(dir, 'read-tree', '-m', '-u', 'HEAD', tree);
  return { dir, remove: () => git(root, 'worktree', 'remove', '--force', dir) };
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '../..');
  const { dir, remove } = snapshot(root);
  let status = 1;
  try {
    // Builds reuse the repository's compiled dependencies, cloned rather than shared, so neither tree writes the other's artifacts; the
    // snapshot's own crates, at another path, build again
    const built = join(root, 'rust/target');
    if (existsSync(built))
      execFileSync('cp', [process.platform === 'darwin' ? '-c' : '--reflink=auto', '-R', built, join(dir, 'rust/target')]);
    const run = (file: string, args: string[], env = {}) =>
      spawnSync(file, args, { cwd: dir, env: { ...outside(), ...env }, stdio: 'inherit' }).status ?? 1;
    status =
      // Unless CI is set and LEFTHOOK is not, lefthook's install script installs the snapshot's hooks into the repository's, which its
      // worktrees share
      // @see https://github.com/evilmartians/lefthook/blob/v2.1.14/packaging/registries/npm/lefthook/postinstall.js#L6
      run('pnpm', ['install', '--frozen-lockfile', '--offline', '--silent'], { CI: '1', LEFTHOOK: '0' }) ||
      run(process.execPath, ['tools/check/check.ts', '--changed']);
    // Each gate's log, where pnpm check leaves it
    const gateOutput = join(dir, '.check');
    mkdirSync(join(root, '.check'), { recursive: true });
    const written = existsSync(gateOutput) ? readdirSync(gateOutput).filter((name) => name.endsWith('.log')) : [];
    for (const name of written) copyFileSync(join(gateOutput, name), join(root, '.check', name));
  } finally {
    remove();
  }
  process.exitCode = status;
}
