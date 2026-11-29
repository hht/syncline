import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { openSyncline } from 'syncline/expo';

// A page whose buttons open, write, and read local databases, showing each outcome as text for the end-to-end test to check.

const item = sqliteTable('item', { id: text().primaryKey() });

/** Opens database `name` offline: the sync URL answers nothing, and local work never waits for it. */
async function opened(name: string) {
  const syncline = openSyncline({
    name,
    userID: 'user',
    schema: { item },
    url: 'http://127.0.0.1:9/sync',
    allowCleartext: true,
    token: async () => 'token',
  });
  await syncline.waitForReady();
  return syncline;
}

async function written() {
  for (const [name, id] of [
    ['first', 'a'],
    ['second', 'b'],
  ] as const) {
    const syncline = await opened(name);
    await syncline.write((tx) => tx.insert(item).values({ id }));
    await syncline.close();
  }
  return 'written';
}

async function read() {
  const contents: string[] = [];
  for (const name of ['first', 'second']) {
    const syncline = await opened(name);
    const ids = await syncline.db.select().from(item).orderBy(item.id);
    contents.push(`${name}: ${ids.map(({ id }) => id).join(',')}`);
    await syncline.close();
  }
  return contents.join('; ');
}

/** Opens six databases one after another; a site keeps at most five. */
async function openedSix() {
  const outcomes: string[] = [];
  for (const name of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']) {
    try {
      await (await opened(name)).close();
      outcomes.push('ok');
    } catch (error) {
      outcomes.push(error instanceof Error ? error.message : String(error));
    }
  }
  return outcomes.join('; ');
}

/** Deletes the first database, which frees its file for the sixth. */
async function replaced() {
  await (await opened('first')).delete();
  await (await opened('sixth')).close();
  return 'replaced';
}

const actions = { write: written, read, 'open-six': openedSix, replace: replaced };

export function App() {
  const [outcome, setOutcome] = useState('loaded');
  const run = (action: () => Promise<string>) => {
    setOutcome('running');
    action().then(setOutcome, (error: unknown) => setOutcome(`failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  return (
    <View>
      {Object.entries(actions).map(([name, action]) => (
        <Pressable key={name} nativeID={name} onPress={() => run(action)}>
          <Text>{name}</Text>
        </Pressable>
      ))}
      <Text nativeID="outcome">{outcome}</Text>
    </View>
  );
}
