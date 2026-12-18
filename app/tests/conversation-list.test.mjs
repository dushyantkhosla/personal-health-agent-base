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

function appendUserMessage(conversationId, content, timestamp) {
  return runtime.harness.commit(
    (tx) =>
      tx.appendEntry(conversationId, {
        kind: 'pi.user',
        model: [{ role: 'user', content, timestamp }]
      }),
    BACKGROUND_CONTEXT
  );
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
