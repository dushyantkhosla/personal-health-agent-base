import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'message-limits-test-token';
const MAX_MESSAGE_CHARS = 32 * 1024;
const MAX_REQUEST_ID_CHARS = 128;

let server;
let baseUrl;
let tempDir;
let serverLogs = '';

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
      // The configured model is intentionally absent from the catalog, so the
      // truthful health endpoint reports 503; any health response means the
      // server is up and ready to validate requests.
      await response.body?.cancel();
      if (response.ok || response.status === 503) return;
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

async function api(path, init = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers
    }
  });
}

async function createConversation() {
  const response = await api('/api/conversations', { method: 'POST' });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(typeof body.id, 'number');
  return body.id;
}

async function submitMessage(conversationId, payload) {
  return api(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

async function traceEntries(conversationId) {
  const response = await api(`/api/conversations/${conversationId}/trace`);
  assert.equal(response.status, 200);
  const body = await response.json();
  return body.entries;
}

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'message-limits-test-'));
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['build'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PWA_AUTH_TOKEN: TOKEN,
      DATA_DIR: join(tempDir, 'data'),
      WORKSPACE_DIR: join(APP_DIR, '..', 'workspace'),
      // No catalog entry means a run fails before any provider network call.
      MODEL_PROVIDER: 'openai',
      MODEL_ID: 'nonexistent-message-limits-test-model',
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

test('oversized chat message is rejected with a clear 4xx error and is not stored', async () => {
  const conversationId = await createConversation();
  const before = await traceEntries(conversationId);
  assert.equal(before.length, 0);

  const response = await submitMessage(conversationId, {
    content: 'a'.repeat(MAX_MESSAGE_CHARS + 1)
  });
  assert.ok(response.status >= 400 && response.status < 500, `status ${response.status}`);
  const body = await response.json();
  assert.match(body.error, /message content/i);
  assert.match(body.error, new RegExp(String(MAX_MESSAGE_CHARS)));

  const after = await traceEntries(conversationId);
  assert.equal(after.length, before.length, 'rejected message must not be stored');
});

test('oversized request identifier is rejected with a clear 4xx error and nothing is stored', async () => {
  const conversationId = await createConversation();
  const before = await traceEntries(conversationId);
  assert.equal(before.length, 0);

  const response = await submitMessage(conversationId, {
    content: 'A normal health question.',
    requestId: 'r'.repeat(MAX_REQUEST_ID_CHARS + 1)
  });
  assert.ok(response.status >= 400 && response.status < 500, `status ${response.status}`);
  const body = await response.json();
  assert.match(body.error, /request ?id/i);
  assert.match(body.error, new RegExp(String(MAX_REQUEST_ID_CHARS)));

  const after = await traceEntries(conversationId);
  assert.equal(after.length, before.length, 'rejected submission must not be stored');
});

test('normal messages at the caps are accepted for follow-up and steer submissions', async () => {
  for (const whenBusy of ['followUp', 'steer']) {
    const conversationId = await createConversation();
    const content = 'x'.repeat(MAX_MESSAGE_CHARS);
    const response = await submitMessage(conversationId, {
      content,
      whenBusy,
      requestId: 'i'.repeat(MAX_REQUEST_ID_CHARS)
    });
    assert.equal(response.status, 202, `${whenBusy} status: ${await response.clone().text()}`);
    const body = await response.json();
    assert.equal(typeof body.id, 'number');

    const entries = await traceEntries(conversationId);
    const userEntry = entries.find(
      (entry) => entry.kind === 'pi.user' && entry.model?.[0]?.content === content
    );
    assert.ok(userEntry, `${whenBusy} submission is stored normally`);
  }
});
