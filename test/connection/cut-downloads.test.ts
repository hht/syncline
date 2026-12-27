import { expect, test } from 'vitest';
import { offline } from '../../src/expo/status.ts';
import { pullNeeded } from '../../src/protocol/messages.ts';
import { flush } from '../support/test-drive.ts';
import { note, setup } from './test-status.ts';

// What the status shows of a download that ends before it lands.

test.for(['reconnect()', 'a cloud asking for a pull first'])(
  'a download %s cuts short no longer shows as running until the next one starts',
  async (cut) => {
    const { network, server, connection, run } = setup();
    connection.start();
    await run();
    /** Delivers what the network carries, but answers no pull. */
    const deliver = async () => {
      for (await flush(); network.ready().includes('deliver'); await flush()) network.deliver();
    };
    // A change past what a notification carries: the device hears of it and pulls
    server.mutate((tx) => {
      for (let id = 0; id < 1000; id += 1) tx.insert(note, { id: `m${id}` });
    });
    await deliver();
    expect(connection.status()).toMatchObject({ connected: true, downloading: true });
    if (cut === 'reconnect()') connection.reconnect();
    else {
      for (const socket of network.accepted) socket.close(pullNeeded, 'not on history');
      await deliver();
    }
    const { connected, connecting, downloading, downloadProgress } = connection.status();
    expect({ connected, connecting, downloading, downloadProgress }).toEqual({ ...offline, connecting: true });
    connection.stop();
  },
);
