import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkCommitMessage } from './commit-message.ts';

// The commit-msg hook runs once the index holds what the commit records; without rename detection, moving a protected file out lists its
// old path too.
const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const problems = checkCommitMessage(readFileSync(process.argv[2] ?? '', 'utf8'), staged);
console.log(problems.length > 0 ? `✍️ commit-message ❌ ${problems.length} problem(s)` : '✍️ commit-message ✅ passed');
for (const problem of problems) console.log(`   commit message: ${problem}`);
process.exitCode = problems.length > 0 ? 1 : 0;
