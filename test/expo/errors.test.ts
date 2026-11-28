import { expect, test } from 'vitest';
import { AccountMismatchError, deserializeError, PendingWritesError, serializeError } from '../../src/expo/errors.ts';

// Reconstructs errors passed from Worker to page through postMessage structured cloning.

const across = (error: unknown) => deserializeError(structuredClone(serializeError(error)));

test('Worker errors retain message without prepending "Error: "', () => {
  expect(across(new Error('Local database is closed'))).toEqual(new Error('Local database is closed'));
  expect(across('broken')).toEqual(new Error('broken'));
});

test('other errors preserve Worker stack trace across boundary so caller can locate failure', () => {
  const original = new Error('Pull failed');
  expect(across(original).stack).toBe(original.stack);
});

test('an error without a stack trace (stack is non-standard) serializes its message alone', () => {
  const bare = new Error('Pull failed');
  delete bare.stack;
  expect(serializeError(bare)).toStrictEqual({ message: 'Pull failed' });
});

test('an account mismatch and pending writes of another user are errors named for what happened, saying what to do', () => {
  expect(new AccountMismatchError('u1', 'u2')).toMatchObject({
    name: 'AccountMismatchError',
    message: 'Account mismatch: local database belongs to u1, but cloud is u2; sync stopped, reopen with current account',
    stored: 'u1',
    cloud: 'u2',
  });
  expect(new PendingWritesError('u0', 2)).toMatchObject({
    name: 'PendingWritesError',
    message: 'Previous user (u0) still has 2 pending writes waiting to upload',
    userID: 'u0',
    count: 2,
  });
});
