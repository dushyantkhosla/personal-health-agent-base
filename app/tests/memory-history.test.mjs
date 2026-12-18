import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { searchHistory } from '../src/lib/server/agent/memory.ts';

let dataDir;
let harness;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'pha-memory-history-'));
  const storage = await openNodeSqliteStorage(join(dataDir, 'agent.sqlite'));
  harness = await Harness.open(
    storage,
    { models: builtinModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT
  );
});

after(async () => {
  await harness?.close(BACKGROUND_CONTEXT);
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

async function seedConversation(entries) {
  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  );
  for (const entry of entries) {
    await harness.commit(
      (tx) =>
        tx.appendEntry(conversation.id, {
          kind: 'test.message',
          model: [{ role: 'user', content: entry.text, timestamp: entry.timestamp }]
        }),
      BACKGROUND_CONTEXT
    );
  }
  return conversation.id;
}

function indexedRows(historyDir) {
  const db = new DatabaseSync(join(historyDir, 'history.sqlite'));
  try {
    return db
      .prepare(
        `SELECT conversation_id AS conversationId, COUNT(*) AS count
         FROM indexed_entries
         GROUP BY conversation_id
         ORDER BY conversation_id`
      )
      .all()
      .map((row) => ({ conversationId: Number(row.conversationId), count: Number(row.count) }));
  } finally {
    db.close();
  }
}

function poisonUnrelatedConversations(realHarness, allowedId) {
  const rejected = (what) => new Error(`scoped search must not ${what}`);
  return {
    async commit(change, context, options) {
      return realHarness.commit(async (tx) => {
        const guarded = new Proxy(tx, {
          get(target, property) {
            if (property === 'scanConversations') {
              return () => {
                throw rejected('scan all conversations');
              };
            }
            if (property === 'conversation') {
              return (id, ...args) => {
                if (id !== allowedId) throw rejected(`read unrelated conversation ${id}`);
                return target.conversation(id, ...args);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
        return change(guarded);
      }, context, options);
    },
    async scanConversations() {
      throw rejected('scan all conversations');
    },
    async conversation(id, context) {
      if (id !== allowedId) throw rejected(`read unrelated conversation ${id}`);
      return realHarness.conversation(id, context);
    }
  };
}

test('scoped search returns only the requested conversation and indexes no unrelated conversation', async () => {
  const historyDir = join(dataDir, 'history-scoped-only');
  const targetId = await seedConversation([
    { text: 'scoped needle target record', timestamp: 1_700_000_000_000 }
  ]);
  const unrelatedId = await seedConversation([
    { text: 'scoped needle unrelated record', timestamp: 1_700_000_001_000 }
  ]);

  const output = await searchHistory(
    harness,
    historyDir,
    { query: 'scoped needle', conversationId: targetId },
    BACKGROUND_CONTEXT
  );

  assert.match(output, new RegExp(`conversation=${targetId}\\b`));
  assert.match(output, /target record/);
  assert.equal(
    output.includes(`conversation=${unrelatedId}`),
    false,
    `scoped output included unrelated conversation:\n${output}`
  );
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: targetId, count: 1 }]);
});

test('scoped search does not scan or read unrelated conversations', async () => {
  const historyDir = join(dataDir, 'history-poisoned');
  const targetId = await seedConversation([
    { text: 'poison guard target record', timestamp: 1_700_000_002_000 }
  ]);
  const unrelatedId = await seedConversation([
    { text: 'poison guard unrelated record', timestamp: 1_700_000_003_000 }
  ]);
  const guardedHarness = poisonUnrelatedConversations(harness, targetId);

  const output = await searchHistory(
    guardedHarness,
    historyDir,
    { query: 'poison guard', conversationId: targetId },
    BACKGROUND_CONTEXT
  );

  assert.match(output, new RegExp(`conversation=${targetId}\\b`));
  assert.match(output, /target record/);
  assert.equal(output.includes(`conversation=${unrelatedId}`), false);
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: targetId, count: 1 }]);
});
