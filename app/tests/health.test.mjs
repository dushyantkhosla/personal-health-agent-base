import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestServer } from './harness.js';

const TOKEN = 'health-test-token';

async function startHealthServer({
  modelProvider = 'openai',
  modelId = 'gpt-4o-mini',
  agentName = 'Health Test Agent',
  extensions = {}
} = {}) {
  return startTestServer({
    copyWorkspace: false,
    acceptUnhealthy: true,
    env: {
      PWA_AUTH_TOKEN: TOKEN,
      MODEL_PROVIDER: modelProvider,
      MODEL_ID: modelId,
      AGENT_NAME: agentName,
      COOKIE_SECURE: 'false'
    },
    prepareWorkspace: async (workspace) => {
      if (Object.keys(extensions).length > 0) {
        const extensionsDir = join(workspace, 'extensions');
        await mkdir(extensionsDir, { recursive: true });
        for (const [name, content] of Object.entries(extensions)) {
          await writeFile(join(extensionsDir, name), content);
        }
      }
    }
  });
}

function health(server) {
  return fetch(`${server.baseUrl}/api/health`);
}

test('health returns 503 naming workspace extensions that failed to load', async () => {
  const server = await startHealthServer({
    extensions: {
      'broken-extension.ts': "throw new Error('boom from broken extension');\n"
    }
  });
  try {
    const response = await health(server);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.status, 'error');
    assert.equal(body.ready, false);
    const text = JSON.stringify(body);
    assert.match(text, /broken-extension\.ts/);
    assert.match(text, /boom from broken extension/);
  } finally {
    await server.stop();
  }
});

test('health returns 503 when the configured model is not in the catalog', async () => {
  const server = await startHealthServer({
    modelProvider: 'openai',
    modelId: 'not-a-real-model-id'
  });
  try {
    const response = await health(server);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.status, 'error');
    assert.equal(body.ready, false);
    assert.match(JSON.stringify(body), /openai\/not-a-real-model-id/);
  } finally {
    await server.stop();
  }
});

test('health returns ok with agent and model identity for a fully configured agent', async () => {
  const server = await startHealthServer({
    modelProvider: 'openai',
    modelId: 'gpt-4o-mini',
    agentName: 'Healthy Test Agent'
  });
  try {
    const response = await health(server);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.ready, true);
    assert.equal(body.agent, 'Healthy Test Agent');
    assert.equal(body.model, 'openai/gpt-4o-mini');
  } finally {
    await server.stop();
  }
});
