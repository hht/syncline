import { isDeepStrictEqual } from 'node:util';
import { expect, test } from 'vitest';
import { lean } from '../support/test-lean.ts';
import { type ChunkAnswer, type ChunkInput, PullWorld } from './test-pull-world.ts';

// Holds how a pull is cut into chunks to its Lean definition (proofs/Spec/Pull.lean), whose theorems say that a device ends with what the
// space shows it wherever chunks end and whatever is written between them. Each chunk of the real reader is compared with the definition's
// from the same storage and position, one ended by the rows it read with those the definition ends after any step, and each device with the space once its pull is over.

/** Random spaces, each with two devices pulling while it is written to and deployed. */
function play(seed: number, runs: number) {
  const chunks: { input: ChunkInput; answer: ChunkAnswer }[] = [];
  for (let run = 0; run < runs; run += 1) {
    const world = new PullWorld(seed * 1000 + run);
    const devices = [world.device(), world.device()] as const;
    for (let step = 0; step < 60; step += 1) {
      const action = world.pick(10);
      if (action < 3) world.write();
      else if (action === 3) world.redeploy();
      else world.pull(devices[world.pick(2) as 0 | 1], world.pick(3) === 0 ? 1 + world.pick(8) : Number.POSITIVE_INFINITY);
    }
    chunks.push(...world.inputs.map((input, index) => ({ input, answer: world.answers[index] as ChunkAnswer })));
  }
  return chunks;
}

test('every chunk is the one the Lean definition gives, and a device ends with what the space shows it', () => {
  const chunks = play(Number(process.env.SEED ?? 1), Number(process.env.RUNS ?? 150));
  const expected = lean(
    'pull',
    chunks.map(({ input }) => input),
  );
  const wrong = chunks.filter(({ answer }, index) => {
    const answers = expected[index] as ChunkAnswer[];
    return !answers.some((one) => isDeepStrictEqual(one, answer));
  });
  expect(wrong.slice(0, 1)).toEqual([]);

  // Every way a chunk starts and ends is among them
  const count = (is: (input: ChunkInput, answer: ChunkAnswer) => unknown) => chunks.filter(({ input, answer }) => is(input, answer)).length;
  const met = {
    'pulls in full': count(({ cleared }) => cleared),
    'has ranges to pull again': count(({ ranges }) => ranges.length > 0),
    'has buckets added': count(({ added }) => added.length > 0),
    'goes on from its last pull': count(({ from_, to, scan, skip, at_ }) => !scan && from_ === to && to === at_ && skip === 0),
    'resumes within a table': count(({ scan }) => scan?.[1]),
    'resumes within a commit': count(({ skip }) => skip > 0),
    'ends within a table': count((_, { position }) => position?.scan?.[1]),
    'ends in the log': count((_, { position }) => position && !position.scan),
    'opens another round': count(({ to }, { position }) => position?.scan && position.from === to),
    'drops a table': count((_, { ops }) => ops.some(([op]) => op === 'drop')),
    'ends at the head': count((_, { done }) => done),
  };
  expect(Object.entries(met).filter(([, times]) => times < 20)).toEqual([]);
});
