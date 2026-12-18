import test from 'node:test';
import assert from 'node:assert/strict';
import { expectStartupFailure, startTestServer } from './harness.js';

test('server refuses to start when PWA_AUTH_TOKEN is missing', async () => {
  const result = await expectStartupFailure({ PWA_AUTH_TOKEN: undefined });
  assert.notEqual(result.exitCode, 0, `expected non-zero exit, got ${result.exitCode}\n${result.output}`);
  assert.match(result.output, /PWA_AUTH_TOKEN/);
  assert.match(result.output, /not set|missing/i);
});

test('server refuses to start when PWA_AUTH_TOKEN is still the known default', async () => {
  const result = await expectStartupFailure({ PWA_AUTH_TOKEN: 'dev-token-change-me' });
  assert.notEqual(result.exitCode, 0, `expected non-zero exit, got ${result.exitCode}\n${result.output}`);
  assert.match(result.output, /PWA_AUTH_TOKEN/);
  assert.match(result.output, /default/i);
});

test('configured server reaches ready, passes health, and seeds a conversation', async (t) => {
  const server = await startTestServer();
  t.after(() => server.stop());

  assert.equal(server.health.status, 'ok');
  assert.equal(server.health.ready, true);
  assert.equal(server.health.model, 'openai/gpt-4o-mini');

  const healthResponse = await server.request('/api/health', { token: null });
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.ready, true);

  const id = await server.seedConversation();
  assert.equal(typeof id, 'number');

  const listResponse = await server.request('/api/conversations');
  assert.equal(listResponse.status, 200);
  /** @type {{ conversations: Array<{ id: number }> }} */
  const { conversations } = await listResponse.json();
  assert.ok(conversations.some((conversation) => conversation.id === id));
});
