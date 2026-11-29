import { expect, test } from 'vitest';
import { Space } from '../../../src/cloud/space.ts';
import { exportChunk } from '../../../src/features/exports.ts';
import { captureReported } from '../../support/test-errors.ts';
import { eachHostile } from '../../support/test-hostile.ts';
import { createWorkbook, tables, workbook } from '../../support/test-schema.ts';
import { cloudStorage } from '../../support/test-storage.ts';

// Export positions as position() returns them: integrator code, so null (what a SQL lookup finding no row gives) or a value of another
// type restarts from scratch as an unrecognized position does, and comes back as given in from, so the destination's own comparison
// with what it stored still matches.

test('a position that is not text exports from scratch, is reported, and comes back unchanged in from', async () => {
  const space = new Space(cloudStorage(createWorkbook), tables);
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'n' }));
  const reported = captureReported();
  await eachHostile([null], (position) => {
    reported.length = 0;
    const read = exportChunk((from, limit) => space.poll(from, limit), position);
    expect(read.patch[0]).toEqual({ op: 'clear' });
    expect(Object.is(read.from, position)).toBe(true);
    expect(read.reset).toBe(position !== undefined);
    expect(reported).toHaveLength(position === undefined ? 0 : 1);
    if (position !== undefined) expect(reported[0]).toMatch('Unrecognized export position');
  });
});
