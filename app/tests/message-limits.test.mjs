import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './harness.js';

const TOKEN = 'message-limits-test-token';
const MAX_MESSAGE_CHARS = 32 * 1024;
const MAX_REQUEST_ID_CHARS = 128;

let server;

async function createConversation() {
  const response = await server.request('/api/conversations', { method: 'POST' });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(typeof body.id, 'number');
  return body.id;
}

async function submitMessage(conversationId, payload) {
  return server.request(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: payload
  });
}

async function traceEntries(conversationId) {
  const response = await server.request(`/api/conversations/${conversationId}/trace`);
  assert.equal(response.status, 200);
  const body = await response.json();
  return body.entries;
}

before(async () => {
  server = await startTestServer({
    // The configured model is intentionally absent from the catalog, so the
    // truthful health endpoint reports 503; any health response means the
    // server is up and ready to validate requests.
    acceptUnhealthy: true,
    env: {
      PWA_AUTH_TOKEN: TOKEN,
      // No catalog entry means a run fails before any provider network call.
      MODEL_PROVIDER: 'openai',
      MODEL_ID: 'nonexistent-message-limits-test-model',
      COOKIE_SECURE: 'false'
    }
  });
});

after(async () => {
  await server?.stop();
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
