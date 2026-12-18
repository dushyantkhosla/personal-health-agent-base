import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
import { startTestServer } from './harness.js';

const TOKEN = 'trace-test-token';
const SEEDED_ENTRIES = 105;

let app;
let conversationId;
let seededEntryIds = [];

function requestTrace(query = '') {
  return app.request(`/api/conversations/${conversationId}/trace${query}`);
}

async function seedConversation(layout) {
  process.env.DATA_DIR = layout.dataDir;
  process.env.WORKSPACE_DIR = layout.workspaceDir;
  process.env.PWA_AUTH_TOKEN = TOKEN;
  process.env.MODEL_PROVIDER = 'openai';
  process.env.MODEL_ID = 'gpt-4o-mini';

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  const harnessModule = await jiti.import('../src/lib/server/agent/harness.ts');
  const { createAgentConversation } = await jiti.import('../src/lib/server/conversations.ts');
  const runtime = await harnessModule.getRuntime();
  const conversation = await createAgentConversation(runtime);
  conversationId = conversation.id;

  const ids = await runtime.harness.commit(async (tx) => {
    const appended = [];
    for (let i = 1; i <= SEEDED_ENTRIES; i++) {
      const last = i === SEEDED_ENTRIES;
      const role = last ? 'assistant' : i % 7 === 0 ? 'toolResult' : i % 2 === 0 ? 'assistant' : 'user';
      const model =
        role === 'toolResult'
          ? [
              {
                role,
                toolName: 'run_data_python',
                content: [{ type: 'text', text: `tool result ${i}` }],
                details: { tool: 'run_data_python', ok: false, error: 'python_error' },
                isError: true
              }
            ]
          : [
              {
                role,
                content: [{ type: 'text', text: last ? 'FINAL ANSWER: seeded trace complete' : `${role} entry ${i}` }]
              }
            ];
      const entry = await tx.appendEntry(conversation.id, {
        kind: role === 'toolResult' ? 'pi.tool-result' : role === 'user' ? 'pi.user' : 'pi.assistant',
        model
      });
      appended.push(Number(entry.id));
    }
    return appended;
  }, BACKGROUND_CONTEXT);
  seededEntryIds = ids;
  await runtime.harness.close(BACKGROUND_CONTEXT);
}

before(async () => {
  app = await startTestServer({
    copyWorkspace: false,
    env: {
      PWA_AUTH_TOKEN: TOKEN,
      MODEL_PROVIDER: 'openai',
      MODEL_ID: 'gpt-4o-mini',
      COOKIE_SECURE: 'false'
    },
    beforeStart: seedConversation
  });
});

after(async () => {
  await app?.stop();
});

test('trace without a cursor returns the unchanged first 100 entries in ascending order', async () => {
  const response = await requestTrace();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, conversationId);
  assert.equal(body.entries.length, 100);
  assert.deepEqual(
    body.entries.map((entry) => entry.id),
    seededEntryIds.slice(0, 100)
  );
});

test('trace cursor paging reaches entries beyond 100 in order through the final answer', async () => {
  const firstResponse = await requestTrace();
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.equal(first.entries.length, 100);
  assert.equal(typeof first.nextCursor, 'string', 'first trace window should expose a continuation cursor');
  assert.equal(first.next, undefined, 'only the single nextCursor field is exposed');

  const secondResponse = await requestTrace(`?cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.equal(secondResponse.status, 200);
  const second = await secondResponse.json();
  assert.deepEqual(
    second.entries.map((entry) => entry.id),
    seededEntryIds.slice(100)
  );
  assert.equal(second.nextCursor, undefined, 'last window has no continuation cursor');
  assert.equal(second.next, undefined);
  assert.equal(second.entries.length, SEEDED_ENTRIES - 100);

  const finalMessage = second.entries.at(-1).model[0];
  assert.equal(finalMessage.role, 'assistant');
  assert.match(JSON.stringify(finalMessage.content), /FINAL ANSWER: seeded trace complete/);

  const allIds = [...first.entries, ...second.entries].map((entry) => entry.id);
  assert.deepEqual(allIds, seededEntryIds);
});

test('trace rejects malformed cursors without a server error', async () => {
  const malformed = [
    'not-a-valid-cursor',
    '100',
    encodeURIComponent(JSON.stringify({ after: 100, order: 'ascending' })),
    encodeURIComponent(JSON.stringify('100'))
  ];
  for (const raw of malformed) {
    const response = await requestTrace(`?cursor=${raw}`);
    assert.equal(response.status, 400, `cursor ${raw} should be rejected`);
    const body = await response.json();
    assert.match(body.error, /cursor/i);
  }
});
