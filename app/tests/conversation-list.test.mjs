import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const WORKSPACE_DIR = fileURLToPath(new URL('../../workspace', import.meta.url));

let runtime;
let BACKGROUND_CONTEXT;
let createAgentConversation;
let listConversations;
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'pha-conversation-list-'));
  process.env.DATA_DIR = dataDir;
  process.env.WORKSPACE_DIR = WORKSPACE_DIR;
  process.env.MODEL_PROVIDER = 'openai';
  process.env.MODEL_ID = 'gpt-4o-mini';

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  ({ BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context'));
  const harnessModule = await jiti.import('../src/lib/server/agent/harness.ts');
  runtime = await harnessModule.getRuntime();
  ({ createAgentConversation, listConversations } = await jiti.import(
    '../src/lib/server/conversations.ts'
  ));
});

after(async () => {
  await runtime?.harness.close(BACKGROUND_CONTEXT);
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const OWNER_TASK = {
  definition: {
    name: 'conversation-list-owner-task',
    version: 1,
    initial: () => ({ phase: 'idle' }),
    phases: {
      idle: async () => ({
        status: 'sleeping',
        until: Date.now() + 3_600_000,
        checkpoint: { phase: 'idle' }
      })
    },
    abort: async () => {}
  }
};

function appendMessage(conversationId, role, content, timestamp) {
  return runtime.harness.commit(
    (tx) =>
      tx.appendEntry(conversationId, {
        kind: role === 'user' ? 'pi.user' : 'pi.assistant',
        model: [{ role, content, timestamp }]
      }),
    BACKGROUND_CONTEXT
  );
}

function appendUserMessage(conversationId, content, timestamp) {
  return appendMessage(conversationId, 'user', content, timestamp);
}

async function createTaskOwnedChild(parentConversationId, content, timestamp) {
  const taskId = await runtime.harness.commit(
    (tx) =>
      tx.createTask(OWNER_TASK, null, {
        ownership: { kind: 'conversation' },
        conversationId: parentConversationId,
        background: true
      }),
    BACKGROUND_CONTEXT
  );
  const child = await runtime.harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'task', taskId } }),
    BACKGROUND_CONTEXT
  );
  await appendUserMessage(child.id, content, timestamp);
  return child;
}

/** Count transcript entry reads per conversation through the harness's public methods. */
function countEntryReads(harness) {
  const reads = new Map();
  const bump = (id) => reads.set(id, (reads.get(id) ?? 0) + 1);
  const originalConversation = harness.conversation;
  const originalCommit = harness.commit;

  harness.conversation = async function (...args) {
    const conversation = await originalConversation.apply(this, args);
    if (!conversation) return conversation;
    return new Proxy(conversation, {
      get(target, prop) {
        if (prop === 'entries') {
          return (...entryArgs) => {
            bump(conversation.id);
            return target.entries(...entryArgs);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  };

  harness.commit = function (change, context, options) {
    return originalCommit.call(
      this,
      (tx) => {
        const proxiedTx = new Proxy(tx, {
          get(target, prop) {
            if (prop === 'scanEntries') {
              return (query, ...rest) => {
                if (query?.conversationId !== undefined) bump(query.conversationId);
                return target.scanEntries(query, ...rest);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
        return change(proxiedTx);
      },
      context,
      options
    );
  };

  return {
    for(id) {
      return reads.get(id) ?? 0;
    },
    reset() {
      reads.clear();
    },
    restore() {
      harness.conversation = originalConversation;
      harness.commit = originalCommit;
    }
  };
}

test('repeated listing performs no per-conversation entry reads for unchanged conversations', async () => {
  const first = await createAgentConversation(runtime);
  const second = await createAgentConversation(runtime);
  await appendUserMessage(first.id, 'First question', 1_000);
  await appendUserMessage(second.id, 'Second question', 2_000);

  const reads = countEntryReads(runtime.harness);
  try {
    const initial = await listConversations(runtime);
    assert.ok(reads.for(first.id) > 0, 'first listing reads the conversation entries');
    assert.ok(reads.for(second.id) > 0, 'first listing reads the conversation entries');

    reads.reset();
    const refreshed = await listConversations(runtime);
    assert.equal(reads.for(first.id), 0, 'unchanged conversation needs no entry reads');
    assert.equal(reads.for(second.id), 0, 'unchanged conversation needs no entry reads');
    assert.deepEqual(refreshed, initial, 'refreshed summaries match the initial listing');
  } finally {
    reads.restore();
  }
});

test('listing keeps titles, timestamps, ordering and hides task-owned children', async () => {
  const parent = await createAgentConversation(runtime);
  const titled = await createAgentConversation(runtime);
  const long = await createAgentConversation(runtime);
  const empty = await createAgentConversation(runtime);

  await appendUserMessage(titled.id, '  Meal   plan\nfor the week  ', 9_000);
  await appendMessage(titled.id, 'assistant', 'reply', 9_500);
  await appendUserMessage(long.id, 'x'.repeat(100), 9_000);
  const child = await createTaskOwnedChild(parent.id, 'Hidden specialist trace', 99_000);

  const summaries = await listConversations(runtime);
  const byId = new Map(summaries.map((summary) => [summary.id, summary]));

  assert.equal(byId.get(titled.id)?.title, 'Meal plan for the week');
  assert.equal(byId.get(titled.id)?.updatedAt, 9_500);
  assert.equal(byId.get(long.id)?.title, `${'x'.repeat(77)}…`);
  assert.equal(byId.get(long.id)?.updatedAt, 9_000);
  assert.equal(byId.get(empty.id)?.title, 'New conversation');
  assert.equal(byId.get(empty.id)?.updatedAt, 0);
  assert.equal(byId.has(child.id), false, 'task-owned child conversations stay hidden');

  const ownOrder = summaries
    .filter((summary) => [titled.id, long.id, empty.id].includes(summary.id))
    .map((summary) => summary.id);
  assert.deepEqual(ownOrder, [titled.id, long.id, empty.id], 'newest conversations first');
  for (let index = 1; index < summaries.length; index += 1) {
    const previous = summaries[index - 1];
    const current = summaries[index];
    assert.ok(
      previous.updatedAt > current.updatedAt ||
        (previous.updatedAt === current.updatedAt && previous.id > current.id),
      'summaries stay ordered by updatedAt then id descending'
    );
  }
});

test('titles collapse whitespace across text blocks and ignore non-text blocks', async () => {
  const titled = await createAgentConversation(runtime);
  await appendUserMessage(
    titled.id,
    [
      { type: 'text', text: '  First   block  ' },
      { type: 'thinking', thinking: 'internal reasoning' },
      { type: 'text', text: 'second block' }
    ],
    40_000
  );

  const summaries = await listConversations(runtime);
  assert.equal(
    summaries.find((summary) => summary.id === titled.id)?.title,
    'First block second block'
  );
});

test('titles keep the former any-text-property selector for non-text blocks', async () => {
  const titled = await createAgentConversation(runtime);
  await appendUserMessage(
    titled.id,
    [
      { type: 'text', text: '  Visible   title  ' },
      { type: 'thinking', text: 'block carrying text' },
      { type: 'thinking', thinking: 'ignored block without text' },
      { type: 'text', text: 'tail' }
    ],
    45_000
  );

  const summaries = await listConversations(runtime);
  assert.equal(
    summaries.find((summary) => summary.id === titled.id)?.title,
    'Visible title block carrying text tail'
  );
});

test('a new message updates the cached title and timestamp on the next listing', async () => {
  const updated = await createAgentConversation(runtime);
  const unchanged = await createAgentConversation(runtime);
  await appendUserMessage(unchanged.id, 'Old question', 20_000);

  const initial = await listConversations(runtime);
  const initialUpdated = initial.find((summary) => summary.id === updated.id);
  assert.equal(initialUpdated?.title, 'New conversation');
  assert.equal(initialUpdated?.updatedAt, 0);

  const reads = countEntryReads(runtime.harness);
  try {
    await appendUserMessage(updated.id, '  New   topic  ', 30_000);
    const refreshed = await listConversations(runtime);
    const summary = refreshed.find((entry) => entry.id === updated.id);
    assert.equal(summary?.title, 'New topic');
    assert.equal(summary?.updatedAt, 30_000);
    assert.ok(reads.for(updated.id) > 0, 'changed conversation is re-read');
    assert.equal(reads.for(unchanged.id), 0, 'unchanged conversation stays cached');
    assert.ok(
      refreshed.findIndex((entry) => entry.id === updated.id) <
        refreshed.findIndex((entry) => entry.id === unchanged.id),
      'updated conversation moves ahead in ordering'
    );

    reads.reset();
    const repeated = await listConversations(runtime);
    assert.equal(reads.for(updated.id), 0, 'updated summary is cached again');
    assert.deepEqual(repeated, refreshed, 'repeat listing is stable');
  } finally {
    reads.restore();
  }
});
