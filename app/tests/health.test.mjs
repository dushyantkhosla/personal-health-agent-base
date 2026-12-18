import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'health-test-token';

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

async function waitForServer(child, baseUrl, getLogs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before becoming ready (code ${child.exitCode})\n${getLogs()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      await response.body?.cancel();
      return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready in time\n${getLogs()}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const forceKill = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 5_000);
  await exited;
  clearTimeout(forceKill);
}

async function startHealthServer({ modelProvider = 'openai', modelId = 'gpt-4o-mini', agentName = 'Health Test Agent', extensions = {} } = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), 'health-endpoint-test-'));
  const workspace = join(tempDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  if (Object.keys(extensions).length > 0) {
    const extensionsDir = join(workspace, 'extensions');
    await mkdir(extensionsDir, { recursive: true });
    for (const [name, content] of Object.entries(extensions)) {
      await writeFile(join(extensionsDir, name), content);
    }
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['build'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PWA_AUTH_TOKEN: TOKEN,
      DATA_DIR: join(tempDir, 'data'),
      WORKSPACE_DIR: workspace,
      MODEL_PROVIDER: modelProvider,
      MODEL_ID: modelId,
      AGENT_NAME: agentName,
      COOKIE_SECURE: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));

  await waitForServer(child, baseUrl, () => logs);
  return {
    baseUrl,
    logs: () => logs,
    async stop() {
      await stopServer(child);
      await rm(tempDir, { recursive: true, force: true });
    }
  };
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
