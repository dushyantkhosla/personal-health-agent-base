import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'trace-test-token';
const SEEDED_ENTRIES = 105;

let server;
let baseUrl;
let tempDir;
let serverLogs = '';
let conversationId;
let seededEntryIds = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`server exited before becoming ready (code ${server.exitCode})\n${serverLogs}`);
    }
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready in time\n${serverLogs}`);
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGTERM');
  const forceKill = setTimeout(() => {
    if (server.exitCode === null) server.kill('SIGKILL');
  }, 5_000);
  await exited;
  clearTimeout(forceKill);
}

function requestTrace(query = '') {
  return fetch(`${baseUrl}/api/conversations/${conversationId}/trace${query}`, {
    headers: { authorization: `Bearer ${TOKEN}` }
  });
}

async function seedConversation(dataDir, workspace) {
  process.env.DATA_DIR = dataDir;
  process.env.WORKSPACE_DIR = workspace;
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
  tempDir = await mkdtemp(join(tmpdir(), 'trace-paging-test-'));
  const workspace = join(tempDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const dataDir = join(tempDir, 'data');
  await seedConversation(dataDir, workspace);

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['build'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PWA_AUTH_TOKEN: TOKEN,
      DATA_DIR: dataDir,
      WORKSPACE_DIR: workspace,
      MODEL_PROVIDER: 'openai',
      MODEL_ID: 'gpt-4o-mini',
      COOKIE_SECURE: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.setEncoding('utf8');
  server.stderr.setEncoding('utf8');
  server.stdout.on('data', (chunk) => (serverLogs += chunk));
  server.stderr.on('data', (chunk) => (serverLogs += chunk));
  await waitForHealth(baseUrl);
});

after(async () => {
  await stopServer();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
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
