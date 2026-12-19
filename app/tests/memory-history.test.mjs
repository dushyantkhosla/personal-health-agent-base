import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  createHarnessHistorySource,
  openHistoryStore,
  searchHistory
} from '../src/lib/server/agent/history.ts';

let rootDir;
let caseDir;
let harness;

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'pha-memory-history-'));
});

beforeEach(async () => {
  caseDir = mkdtempSync(join(rootDir, 'case-'));
  const storage = await openNodeSqliteStorage(join(caseDir, 'agent.sqlite'));
  harness = await Harness.open(
    storage,
    { models: builtinModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT
  );
});

afterEach(async () => {
  await harness?.close(BACKGROUND_CONTEXT);
  harness = undefined;
});

after(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

async function appendMessage(conversationId, text, timestamp) {
  await harness.commit(
    (tx) =>
      tx.appendEntry(conversationId, {
        kind: 'test.message',
        model: [{ role: 'user', content: text, timestamp }]
      }),
    BACKGROUND_CONTEXT
  );
}

async function seedConversation(entries) {
  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  );
  for (const entry of entries) {
    await appendMessage(conversation.id, entry.text, entry.timestamp);
  }
  return conversation.id;
}

function withHistoryDb(historyDir, read) {
  const db = new DatabaseSync(join(historyDir, 'history.sqlite'));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function indexedRows(historyDir) {
  return withHistoryDb(historyDir, (db) =>
    db
      .prepare(
        `SELECT conversation_id AS conversationId, COUNT(*) AS count
         FROM indexed_entries
         GROUP BY conversation_id
         ORDER BY conversation_id`
      )
      .all()
      .map((row) => ({ conversationId: Number(row.conversationId), count: Number(row.count) }))
  );
}

function entryRows(historyDir) {
  return withHistoryDb(historyDir, (db) =>
    db
      .prepare(
        `SELECT conversation_id AS conversationId, entry_id AS entryId
         FROM indexed_entries
         ORDER BY conversation_id, entry_id`
      )
      .all()
      .map((row) => ({ conversationId: Number(row.conversationId), entryId: Number(row.entryId) }))
  );
}

function ftsRowCount(historyDir) {
  return withHistoryDb(historyDir, (db) => {
    const row = db.prepare('SELECT COUNT(*) AS count FROM history_fts').get();
    return Number(row.count);
  });
}

// Recording fake source: records every call and, when given an allowed
// conversation id, fails the test if History search reaches outside that scope.
function recordingSource({
  allowedId,
  latestEntries = async () => [],
  entryPages = async function* () {}
} = {}) {
  const calls = [];
  const guard = (what) => {
    throw new Error(`scoped search must not ${what}`);
  };
  return {
    calls,
    async latestEntries(conversationId, context) {
      calls.push(['latestEntries', conversationId]);
      if (allowedId !== undefined && conversationId !== allowedId) guard('scan all conversations');
      return latestEntries(conversationId, context);
    },
    async *entryPages(conversationId, minEntryId, context) {
      calls.push(['entryPages', conversationId]);
      if (allowedId !== undefined && conversationId !== allowedId) {
        guard(`read unrelated conversation ${conversationId}`);
      }
      yield* entryPages(conversationId, minEntryId, context);
    }
  };
}

test('history indexing preserves indexed text for structured message content', async () => {
  const historyDir = join(caseDir, 'history');
  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  );
  await harness.commit(
    (tx) =>
      tx.appendEntry(conversation.id, {
        kind: 'test.message',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '  alpha  ' },
              { type: 'thinking', thinking: 'quiet reasoning' },
              { type: 'text', text: '' },
              { type: 'toolCall', name: 'search_history', arguments: { query: 'beta' } },
              { type: 'image', source: { type: 'base64', data: 'abc' } },
              { type: 'unknown', text: 'ignored' }
            ],
            timestamp: 1_700_000_200_000
          }
        ]
      }),
    BACKGROUND_CONTEXT
  );

  const output = await searchHistory(createHarnessHistorySource(harness), historyDir, { query: 'reasoning' }, BACKGROUND_CONTEXT);
  assert.match(output, new RegExp(`conversation=${conversation.id}\\b`));
  assert.match(output, /role=assistant/);
  assert.match(output, /\[reasoning\]/);
  assert.equal(
    withHistoryDb(historyDir, (db) => db.prepare('SELECT content FROM history_fts').get().content),
    '  alpha  \nquiet reasoning\n[tool search_history] {"query":"beta"}\n[image]'
  );
});

test('scoped search returns only the requested conversation and indexes no unrelated conversation', async () => {
  const historyDir = join(caseDir, 'history');
  const targetId = await seedConversation([
    { text: 'scoped needle target record', timestamp: 1_700_000_000_000 }
  ]);
  const unrelatedId = await seedConversation([
    { text: 'scoped needle unrelated record', timestamp: 1_700_000_001_000 }
  ]);

  const output = await searchHistory(
    createHarnessHistorySource(harness),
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
  const historyDir = join(caseDir, 'history');
  const targetId = await seedConversation([
    { text: 'poison guard target record', timestamp: 1_700_000_002_000 }
  ]);
  const unrelatedId = await seedConversation([
    { text: 'poison guard unrelated record', timestamp: 1_700_000_003_000 }
  ]);
  const realSource = createHarnessHistorySource(harness);
  const recording = recordingSource({
    allowedId: targetId,
    latestEntries: (conversationId, context) => realSource.latestEntries(conversationId, context),
    entryPages: (conversationId, minEntryId, context) =>
      realSource.entryPages(conversationId, minEntryId, context)
  });

  const output = await searchHistory(
    recording,
    historyDir,
    { query: 'poison guard', conversationId: targetId },
    BACKGROUND_CONTEXT
  );

  assert.match(output, new RegExp(`conversation=${targetId}\\b`));
  assert.match(output, /target record/);
  assert.equal(output.includes(`conversation=${unrelatedId}`), false);
  assert.deepEqual(recording.calls, [
    ['latestEntries', targetId],
    ['entryPages', targetId]
  ]);
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: targetId, count: 1 }]);
});

test('searchHistory indexes only what a recording source yields for the requested scope', async () => {
  const historyDir = join(caseDir, 'history');
  const recording = recordingSource({
    allowedId: 7,
    async latestEntries(conversationId) {
      return [{ id: conversationId, latestEntryId: 1 }];
    },
    async *entryPages() {
      yield {
        items: [
          {
            id: 1,
            kind: 'test.message',
            model: [{ role: 'user', content: 'recording needle entry', timestamp: 1_700_000_000_000 }]
          }
        ]
      };
    }
  });

  const output = await searchHistory(
    recording,
    historyDir,
    { query: 'recording needle', conversationId: 7 },
    BACKGROUND_CONTEXT
  );

  assert.match(output, /conversation=7/);
  assert.match(output, /recording/);
  assert.deepEqual(recording.calls, [
    ['latestEntries', 7],
    ['entryPages', 7]
  ]);
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: 7, count: 1 }]);
});

test('unscoped search still finds and indexes entries across all conversations', async () => {
  const historyDir = join(caseDir, 'history');
  const firstId = await seedConversation([
    { text: 'beacon first conversation entry', timestamp: 1_700_000_004_000 }
  ]);
  const secondId = await seedConversation([
    { text: 'beacon second conversation entry', timestamp: 1_700_000_005_000 }
  ]);

  const output = await searchHistory(createHarnessHistorySource(harness), historyDir, { query: 'beacon' }, BACKGROUND_CONTEXT);

  assert.match(output, new RegExp(`conversation=${firstId}\\b`));
  assert.match(output, new RegExp(`conversation=${secondId}\\b`));
  assert.deepEqual(indexedRows(historyDir), [
    { conversationId: firstId, count: 1 },
    { conversationId: secondId, count: 1 }
  ]);
});

test('initial history indexing yields to the event loop between pages', async () => {
  const historyDir = join(caseDir, 'history');
  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  );
  const totalEntries = 450;
  await harness.commit(async (tx) => {
    for (let i = 0; i < totalEntries; i += 1) {
      await tx.appendEntry(conversation.id, {
        kind: 'test.message',
        model: [
          { role: 'user', content: `yield probe entry ${i}`, timestamp: 1_700_000_100_000 + i }
        ]
      });
    }
  }, BACKGROUND_CONTEXT);

  let completed = false;
  const pending = searchHistory(createHarnessHistorySource(harness), historyDir, { query: 'yield probe' }, BACKGROUND_CONTEXT).then(
    (output) => {
      completed = true;
      return output;
    }
  );
  const yieldedWhileIndexing = await new Promise((resolve) => {
    setImmediate(() => resolve(!completed));
  });
  const output = await pending;

  assert.equal(
    yieldedWhileIndexing,
    true,
    'history indexing should yield to the event loop between pages'
  );
  assert.match(output, new RegExp(`conversation=${conversation.id}\\b`));
  assert.match(output, /\[yield\] \[probe\] entry 449/);
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: conversation.id, count: totalEntries }]);
  assert.equal(ftsRowCount(historyDir), totalEntries);
});

test('repeated scoped searches stay incremental and append-only', async () => {
  const historyDir = join(caseDir, 'history');
  const targetId = await seedConversation([
    { text: 'journal alpha one', timestamp: 1_700_000_010_000 },
    { text: 'journal beta two', timestamp: 1_700_000_011_000 }
  ]);
  const unrelatedId = await seedConversation([
    { text: 'journal omega unrelated', timestamp: 1_700_000_012_000 }
  ]);

  const firstOutput = await searchHistory(
    createHarnessHistorySource(harness),
    historyDir,
    { query: 'alpha', conversationId: targetId },
    BACKGROUND_CONTEXT
  );
  assert.match(firstOutput, /alpha/);
  assert.equal(firstOutput.includes(`conversation=${unrelatedId}`), false);
  assert.deepEqual(indexedRows(historyDir), [{ conversationId: targetId, count: 2 }]);
  const before = entryRows(historyDir);
  assert.equal(before.length, 2);
  assert.equal(ftsRowCount(historyDir), 2);

  const repeatedOutput = await searchHistory(
    createHarnessHistorySource(harness),
    historyDir,
    { query: 'beta', conversationId: targetId },
    BACKGROUND_CONTEXT
  );
  assert.match(repeatedOutput, /beta/);
  assert.deepEqual(entryRows(historyDir), before);
  assert.equal(ftsRowCount(historyDir), 2);

  await appendMessage(targetId, 'journal gamma three', 1_700_000_020_000);
  await appendMessage(unrelatedId, 'journal omega unrelated update', 1_700_000_021_000);

  const appendedOutput = await searchHistory(
    createHarnessHistorySource(harness),
    historyDir,
    { query: 'gamma', conversationId: targetId },
    BACKGROUND_CONTEXT
  );
  assert.match(appendedOutput, /gamma/);
  assert.equal(appendedOutput.includes(`conversation=${unrelatedId}`), false);
  const afterAppend = entryRows(historyDir);
  assert.equal(afterAppend.length, 3);
  assert.deepEqual(afterAppend.slice(0, 2), before);
  assert.equal(new Set(afterAppend.map((row) => `${row.conversationId}:${row.entryId}`)).size, 3);
  assert.equal(ftsRowCount(historyDir), 3);

  const allOutput = await searchHistory(createHarnessHistorySource(harness), historyDir, { query: 'journal' }, BACKGROUND_CONTEXT);
  assert.match(allOutput, new RegExp(`conversation=${targetId}\\b`));
  assert.match(allOutput, new RegExp(`conversation=${unrelatedId}\\b`));
  assert.deepEqual(indexedRows(historyDir), [
    { conversationId: targetId, count: 3 },
    { conversationId: unrelatedId, count: 2 }
  ]);
  assert.deepEqual(entryRows(historyDir).slice(0, 3), afterAppend);
  assert.equal(ftsRowCount(historyDir), 5);
});

test('scoped search for an empty or missing conversation indexes nothing else', async () => {
  const historyDir = join(caseDir, 'history');
  await seedConversation([
    { text: 'missing probe unrelated entry', timestamp: 1_700_000_030_000 }
  ]);
  const empty = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  );

  const emptyOutput = await searchHistory(
    createHarnessHistorySource(harness),
    historyDir,
    { query: 'missing probe', conversationId: empty.id },
    BACKGROUND_CONTEXT
  );
  assert.equal(emptyOutput, 'No matching history.');

  const missingOutput = await searchHistory(
    createHarnessHistorySource(harness),
    historyDir,
    { query: 'missing probe', conversationId: 987_654_321 },
    BACKGROUND_CONTEXT
  );
  assert.equal(missingOutput, 'No matching history.');

  assert.deepEqual(indexedRows(historyDir), []);
  assert.equal(ftsRowCount(historyDir), 0);
});


test('searchHistory uses an explicitly provided store at the store seam', async () => {
  const historyDir = join(caseDir, 'history');
  const realStore = openHistoryStore(historyDir);
  const seen = [];
  const store = {
    maxIndexedEntryId(conversationId) {
      seen.push(['maxIndexedEntryId', conversationId]);
      return realStore.maxIndexedEntryId(conversationId);
    },
    insertPage(conversationId, entries) {
      seen.push(['insertPage', conversationId]);
      return realStore.insertPage(conversationId, entries);
    },
    search(match, filters) {
      seen.push(['search', match]);
      return realStore.search(match, filters);
    }
  };
  const recording = recordingSource({
    allowedId: 9,
    async latestEntries(conversationId) {
      return [{ id: conversationId, latestEntryId: 1 }];
    },
    async *entryPages() {
      yield {
        items: [
          {
            id: 1,
            kind: 'test.message',
            model: [{ role: 'user', content: 'injected store needle', timestamp: 1_700_000_000_000 }]
          }
        ]
      };
    }
  });

  const output = await searchHistory(
    recording,
    historyDir,
    { query: 'injected needle', conversationId: 9 },
    BACKGROUND_CONTEXT,
    store
  );

  assert.match(output, /conversation=9/);
  assert.deepEqual(seen, [
    ['maxIndexedEntryId', 9],
    ['insertPage', 9],
    ['search', '"injected" AND "needle"']
  ]);
});

test('history store keeps the on-disk layout and one open store per data directory', () => {
  const dirA = join(caseDir, 'store-a');
  const dirB = join(caseDir, 'store-b');
  const storeA = openHistoryStore(dirA);
  assert.equal(openHistoryStore(dirA), storeA);

  storeA.insertPage(1, [
    { entryId: 1, document: { text: 'alpha store needle', role: 'user', timestamp: 2_000 } },
    { entryId: 2, document: { text: 'beta store needle', role: 'assistant', timestamp: 3_000 } }
  ]);
  // Re-inserting an already indexed entry is skipped.
  storeA.insertPage(1, [
    { entryId: 2, document: { text: 'duplicate store needle', role: 'assistant', timestamp: 3_000 } }
  ]);
  assert.equal(storeA.maxIndexedEntryId(1), 2);
  assert.equal(storeA.maxIndexedEntryId(9), undefined);
  assert.equal(storeA.search('"needle"', { limit: 10 }).length, 2);
  assert.equal(storeA.search('"duplicate"', { limit: 10 }).length, 0);
  assert.equal(storeA.search('"needle"', { sinceMs: 2_500, limit: 10 }).length, 1);

  const storeB = openHistoryStore(dirB);
  assert.notEqual(storeB, storeA);
  storeB.insertPage(2, [
    { entryId: 1, document: { text: 'other directory needle', role: 'user', timestamp: 4_000 } }
  ]);
  assert.equal(storeB.search('"needle"', { limit: 10 }).length, 1);

  const reopenedA = openHistoryStore(dirA);
  assert.notEqual(reopenedA, storeA);
  assert.equal(reopenedA.maxIndexedEntryId(1), 2);
  assert.equal(reopenedA.search('"needle"', { limit: 10 }).length, 2);
  assert.equal(existsSync(join(dirA, 'history.sqlite')), true);
  assert.equal(existsSync(join(dirB, 'history.sqlite')), true);
  withHistoryDb(dirA, (db) => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.equal(tables.includes('indexed_entries'), true);
    assert.equal(tables.includes('history_fts'), true);
  });
});

test('entry conversion skips system snapshots and prefixes tool results', async () => {
  const historyDir = join(caseDir, 'history');
  const recording = recordingSource({
    async latestEntries() {
      return [{ id: 11, latestEntryId: 3 }];
    },
    async *entryPages() {
      yield {
        items: [
          {
            id: 1,
            kind: 'pi.system',
            model: [{ role: 'system', content: 'system needle hidden', timestamp: 1_000 }]
          },
          {
            id: 2,
            kind: 'test.message',
            model: [{ role: 'toolResult', toolName: 'lookup', content: 'tool needle result', timestamp: 2_000 }]
          },
          {
            id: 3,
            kind: 'test.message',
            model: [{ role: 'assistant', content: [{ type: 'text', text: '   ' }], timestamp: 3_000 }]
          }
        ]
      };
    }
  });

  const output = await searchHistory(recording, historyDir, { query: 'needle' }, BACKGROUND_CONTEXT);
  assert.match(output, /conversation=11 entry=2 role=toolResult/);
  assert.match(output, /\[tool result: lookup\] tool \[needle\] result/);
  assert.equal(output.includes('system needle hidden'), false);
  assert.equal(output.includes('entry=3'), false);
  assert.equal(ftsRowCount(historyDir), 1);
});

test('history search preserves query and timestamp validation messages', async () => {
  const historyDir = join(caseDir, 'history');
  const recording = recordingSource();

  assert.equal(
    await searchHistory(recording, historyDir, { query: '   !!!   ' }, BACKGROUND_CONTEXT),
    'No searchable terms in query.'
  );
  await assert.rejects(
    () => searchHistory(recording, historyDir, { query: 'needle', since: 'not-a-date' }, BACKGROUND_CONTEXT),
    /Invalid "since" timestamp: not-a-date/
  );
  assert.deepEqual(recording.calls, []);
});
