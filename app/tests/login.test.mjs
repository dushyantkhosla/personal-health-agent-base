import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'login-test-token';
const THROTTLE_MAX_FAILURES = 3;
const THROTTLE_WINDOW_MS = 400;

let tempDir;
let mainServer;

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

async function waitForHealth(server, url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.process.exitCode !== null) {
      throw new Error(
        `server exited before becoming ready (code ${server.process.exitCode})\n${server.logs}`
      );
    }
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready in time\n${server.logs}`);
}

async function startServer({ token = TOKEN, workspaceDir, dataDir } = {}) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const child = spawn(process.execPath, ['build'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PWA_AUTH_TOKEN: token,
      DATA_DIR: dataDir ?? join(tempDir, `data-${port}`),
      WORKSPACE_DIR: workspaceDir ?? join(tempDir, 'workspace'),
      MODEL_PROVIDER: 'openai',
      MODEL_ID: 'gpt-4o-mini',
      COOKIE_SECURE: 'false',
      ADDRESS_HEADER: 'x-forwarded-for',
      XFF_DEPTH: '1',
      LOGIN_THROTTLE_MAX_FAILURES: String(THROTTLE_MAX_FAILURES),
      LOGIN_THROTTLE_WINDOW_MS: String(THROTTLE_WINDOW_MS)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => logs.push(chunk));
  child.stderr.on('data', (chunk) => logs.push(chunk));
  const server = { process: child, baseUrl, logs };
  await waitForHealth(server, baseUrl);
  return server;
}

async function stopServer(server) {
  if (!server || server.process.exitCode !== null) return;
  const exited = new Promise((resolve) => server.process.once('exit', resolve));
  server.process.kill('SIGTERM');
  const forceKill = setTimeout(() => {
    if (server.process.exitCode === null) server.process.kill('SIGKILL');
  }, 5_000);
  await exited;
  clearTimeout(forceKill);
}

async function login(baseUrl, token, source) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': source
    },
    body: JSON.stringify({ token })
  });
  const body = await response.json().catch(() => ({}));
  return {
    status: response.status,
    body,
    headers: response.headers,
    sessionCookie: cookiePair(response.headers.get('set-cookie'))
  };
}

function cookiePair(setCookie) {
  return setCookie?.split(';', 1)[0];
}

async function getArtifacts(baseUrl, sessionCookie) {
  return fetch(`${baseUrl}/api/artifacts`, {
    headers: sessionCookie ? { cookie: sessionCookie } : {}
  });
}

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'login-test-'));
  const workspace = join(tempDir, 'workspace');
  await mkdir(join(workspace, 'artifacts'), { recursive: true });
  mainServer = await startServer({ workspaceDir: workspace });
});

after(async () => {
  await stopServer(mainServer);
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test('correct login succeeds and wrong tokens of any length are rejected', async () => {
  const wrongTokens = [
    'x',
    'login-test-toke',
    `${TOKEN}x`,
    'wrong-token-that-is-much-longer-than-the-real-one'
  ];
  for (let index = 0; index < wrongTokens.length; index += 1) {
    const result = await login(mainServer.baseUrl, wrongTokens[index], `203.0.113.${index + 1}`);
    assert.equal(result.status, 401, `wrong token #${index} status`);
    assert.equal(result.body.error, 'Invalid access token');
    assert.equal(result.sessionCookie, undefined);
  }

  const ok = await login(mainServer.baseUrl, TOKEN, '203.0.113.20');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.match(ok.sessionCookie ?? '', /^agent_session=[0-9a-f]{64}$/);
  assert.match(ok.headers.get('set-cookie') ?? '', /HttpOnly/i);

  const artifacts = await getArtifacts(mainServer.baseUrl, ok.sessionCookie);
  assert.equal(artifacts.status, 200);
});

test('rotating PWA_AUTH_TOKEN invalidates existing session cookies', async () => {
  const workspace = join(tempDir, 'workspace');
  const dataDir = join(tempDir, 'rotation-data');
  const first = await startServer({ token: 'rotation-token-one', workspaceDir: workspace, dataDir });
  let oldCookie;
  try {
    const firstLogin = await login(first.baseUrl, 'rotation-token-one', '203.0.113.30');
    assert.equal(firstLogin.status, 200);
    oldCookie = firstLogin.sessionCookie;
    assert.match(oldCookie ?? '', /^agent_session=/);
    assert.equal((await getArtifacts(first.baseUrl, oldCookie)).status, 200);
  } finally {
    await stopServer(first);
  }

  const second = await startServer({ token: 'rotation-token-two', workspaceDir: workspace, dataDir });
  try {
    assert.equal((await getArtifacts(second.baseUrl, oldCookie)).status, 401);
    assert.equal((await login(second.baseUrl, 'rotation-token-one', '203.0.113.31')).status, 401);

    const secondLogin = await login(second.baseUrl, 'rotation-token-two', '203.0.113.32');
    assert.equal(secondLogin.status, 200);
    assert.notEqual(secondLogin.sessionCookie, oldCookie);
    assert.equal((await getArtifacts(second.baseUrl, secondLogin.sessionCookie)).status, 200);
    assert.equal((await getArtifacts(second.baseUrl, oldCookie)).status, 401);
  } finally {
    await stopServer(second);
  }
});
