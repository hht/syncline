import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Runs the Lean definitions in proofs/ on the inputs a test runs the code on. Without the Lean toolchain it throws, never skips.

const proofs = resolve(import.meta.dirname, '../../proofs');

/** Builds the `difftest` executable: the global setup of the tests, as workers building it at once would write the same files. */
export default function setup() {
  const env = { ...process.env, PATH: `${join(homedir(), '.elan/bin')}:${process.env.PATH}` };
  execFileSync('lake', ['build', 'difftest'], { cwd: proofs, env, stdio: ['ignore', 'ignore', 'inherit'] });
}

/** Answers of the Lean definition `name`, as `difftest` knows it, to `inputs`, one each. */
export function lean(name: string, inputs: readonly unknown[]): unknown[] {
  const run = spawnSync(join(proofs, '.lake/build/bin/difftest'), {
    input: inputs.map((input) => `${JSON.stringify({ function: name, input })}\n`).join(''),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (run.error || run.status !== 0) throw run.error ?? new Error(`difftest failed: ${run.stderr}`);
  const answers = run.stdout.trimEnd().split('\n');
  if (answers.length !== inputs.length) throw new Error(`difftest answered ${answers.length} of ${inputs.length} inputs`);
  return answers.map((line): unknown => JSON.parse(line));
}
