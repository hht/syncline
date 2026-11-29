import { drizzle } from 'drizzle-orm/durable-sqlite';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import type { Quota } from '../../src/cloud/server.ts';
import { Server } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import type { SyncStatus } from '../../src/expo/status.ts';
import type { Mutation } from '../../src/protocol/messages.ts';
import { Device } from '../support/test-device.ts';
import { drain } from '../support/test-drive.ts';
import { privateCloud } from '../support/test-entry.ts';
import { captureReported } from '../support/test-errors.ts';
import { type CloudEnd, Network } from '../support/test-network.ts';
import { serving } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';
import { Connection } from '../support/test-sync.ts';

// Shared setup for sync status and manual sync tests: two-table cloud space and an unsynced device.

export const note = sqliteTable('note', { id: text().primaryKey() });
export const draft = sqliteTable('draft', { id: text().primaryKey() });
const createNote = 'CREATE TABLE note (id TEXT PRIMARY KEY)';
const createDraft = 'CREATE TABLE draft (id TEXT PRIMARY KEY)';
const url = 'https://sync.test/space';
/** ~6 rows per chunk: 8 notes split into two pull chunks; fits in a single notification (catch-up, write confirmation). */
const chunkLimit = 250;
export const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'];

export const idle: SyncStatus = {
  connected: false,
  connecting: false,
  downloading: false,
  downloadProgress: undefined,
  pending: 0,
  hasSynced: false,
  downloadError: undefined,
  uploadError: undefined,
  updateNeeded: false,
};

/** Asserts connection is connected, matching `also` properties (defaults to downloadError: undefined). */
export const expectConnected = (connection: Connection, also: object = { downloadError: undefined }) =>
  expect(connection.status()).toMatchObject({ connected: true, ...also });

/** Intercepts and mutates outgoing device mutations to simulate network faults without modifying device internals. */
function tampering(socket: WebSocket, tamper: () => ((mutation: Mutation) => Mutation) | undefined) {
  const send = socket.send.bind(socket);
  socket.send = (data: string) => {
    const change = tamper();
    send(change && data.startsWith('[') ? JSON.stringify((JSON.parse(data) as Mutation[]).map(change)) : data);
  };
  return socket;
}

/**
 * Test harness with 8 cloud notes and an unsynced device. Draft table validation rejects pushes on the server.
 * `tokenFails` controls token generation; `tamper` corrupts outgoing pushes.
 * `run` steps through pending network actions; `quota` configures server write limits.
 */
export function setup(quota?: Quota) {
  const cloud = cloudStorage(createNote, createDraft);
  const refuse = {
    '~standard': { version: 1 as const, vendor: 'test', validate: () => ({ issues: [{ message: 'drafts rejected by cloud' }] }) },
  };
  const space = new Space(cloud, [note, draft], { validation: new Map([[draft, refuse]]) });
  space.mutate((tx) => {
    for (const id of ids) tx.insert(note, { id });
  });
  const events: SynclineEvent[] = [];
  const { network, server } = serving(space, chunkLimit, (event) => events.push(event), { quota });
  const storage = deviceStorage(createNote, createDraft);
  const device = new Device(storage, [note, draft]);
  const state: { tokenFails: boolean; tamper?: (mutation: Mutation) => Mutation } = { tokenFails: false };
  const options = network.options(0);
  const connection = new Connection(device.private, {
    url,
    ...options,
    socket: (address, protocols) => tampering(options.socket(address, protocols), () => state.tamper),
    token: () => (state.tokenFails ? Promise.reject(new Error('failed to get token')) : Promise.resolve('valid')),
    // `run` fires only timers due within a second: no jitter keeps every backoff within it
    random: () => 0,
  });
  const seen: SyncStatus[] = [];
  connection.onStatus((status) => seen.push(status));
  const serverErrors: unknown[] = [];
  /** Executes network tasks; advance=false pauses virtual time to inspect error state immediately. */
  const run = (advance = true) => drain(network, { steps: 100, advance, onError: (error) => serverErrors.push(error) });
  const notes = () => drizzle(storage).select().from(note).orderBy(note.id).all();
  return { cloud, space, server, network, storage, device, state, connection, seen, serverErrors, run, notes, events };
}

/** A device connected to a cloud that answers for `account.name`, alice until a test changes it. */
export async function signedIn() {
  const space = new Space(cloudStorage(createNote, createDraft), [note, draft]);
  space.mutate((tx) => tx.insert(note, { id: 'n1' }));
  const account = { name: 'alice' };
  const network: Network = new Network(
    (items) => items[0],
    () => privateCloud(server, account.name),
  );
  const server: Server<CloudEnd> = new Server(network.sockets(), space, chunkLimit);
  const device = new Device(deviceStorage(createNote, createDraft), [note, draft]);
  const connection = new Connection(device.private, { url, ...network.options(0) });
  const reported = captureReported();
  connection.start();
  await drain(network);
  expect(connection.status()).toMatchObject({ connected: true });
  return { network, server, device, connection, reported, account };
}

export type SignedIn = Awaited<ReturnType<typeof signedIn>>;

/** Server write too large for a notification: connected devices get a hint and pull over HTTP. */
export const writeOversized = (server: ReturnType<typeof setup>['server']) =>
  server.mutate((tx) => {
    for (let n = 0; n < 10; n += 1) tx.insert(note, { id: `note-${'x'.repeat(30)}-${n}` });
  });
