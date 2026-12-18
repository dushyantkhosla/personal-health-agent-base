import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const APP_DIR = resolve(TESTS_DIR, '..');
export const REPO_DIR = resolve(APP_DIR, '..');
const REPO_WORKSPACE_DIR = join(REPO_DIR, 'workspace');
const BUILD_ENTRY = join(APP_DIR, 'build', 'index.js');

export const TEST_AUTH_TOKEN = 'test-token-not-the-known-default';

const ENV_KEYS_TO_RESET = [
  'PWA_AUTH_TOKEN',
  'HOST',
  'PORT',
  'ORIGIN',
  'PUBLIC_URL',
  'DATA_DIR',
  'WORKSPACE_DIR',
  'MODEL_PROVIDER',
  'MODEL_ID',
  'PI_PROVIDER',
  'PI_MODEL',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'DATA_SCIENCE_RUNNER_URL',
  'DATA_SCIENCE_RUNNER_TOKEN',
  'HEALTH_RESEARCH_DOMAINS',
  'COOKIE_SECURE',
  'NODE_ENV'
];

function createTempLayout() {
  const root = mkdtempSync(join(tmpdir(), 'pha-test-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  cpSync(REPO_WORKSPACE_DIR, workspaceDir, { recursive: true });
  return { root, dataDir, workspaceDir };
}

function removeTempLayout(layout) {
  rmSync(layout.root, { recursive: true, force: true });
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      probe.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function buildEnv({ port, dataDir, workspaceDir, overrides = {} }) {
  const env = { ...process.env };
  for (const key of ENV_KEYS_TO_RESET) delete env[key];
  Object.assign(env, {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_URL: `http://127.0.0.1:${port}`,
    PWA_AUTH_TOKEN: TEST_AUTH_TOKEN,
    MODEL_PROVIDER: 'openai',
    MODEL_ID: 'gpt-4o-mini',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    OPENCODE_API_KEY: '',
    OPENROUTER_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    WORKSPACE_DIR: workspaceDir,
    DATA_DIR: dataDir,
    DATA_SCIENCE_RUNNER_URL: '',
    DATA_SCIENCE_RUNNER_TOKEN: '',
    HEALTH_RESEARCH_DOMAINS: 'nhs.uk,cdc.gov,wikipedia.org'
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function spawnServer(env) {
  if (!existsSync(BUILD_ENTRY)) {
    throw new Error(`Build output missing at ${BUILD_ENTRY}; run "npm run build" first.`);
  }

  const child = spawn(process.execPath, ['build'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  let exitResult;
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => {
      exitResult = { code, signal };
      resolveExit(exitResult);
    });
  });

  async function stop(timeoutMs = 5000) {
    if (exitResult) return;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (!exitResult) child.kill('SIGKILL');
    }, timeoutMs);
    const waitTimer = new Promise((resolveWait) => setTimeout(resolveWait, timeoutMs + 1000));
    try {
      await Promise.race([exited, waitTimer]);
    } finally {
      clearTimeout(killTimer);
    }
  }

  return {
    child,
    exited,
    stop,
    isExited: () => exitResult !== undefined,
    exitResult: () => exitResult,
    stdout: () => stdout,
    stderr: () => stderr,
    output: () => [stdout, stderr].filter(Boolean).join('\n')
  };
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function waitForReady(baseUrl, server, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (server.isExited()) {
      const result = server.exitResult();
      throw new Error(
        `Server exited before becoming ready (code=${result?.code}, signal=${result?.signal}).\n${server.output()}`
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const body = await response.json();
        if (body?.ready === true) return body;
        lastError = new Error(`health response was not ready: ${JSON.stringify(body)}`);
      } else {
        lastError = new Error(`GET /api/health returned ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(
    `Server did not become ready within ${timeoutMs}ms: ${lastError?.message ?? 'unknown error'}\n${server.output()}`
  );
}

function waitForExit(server, timeoutMs) {
  return new Promise((resolveWait) => {
    if (server.isExited()) {
      resolveWait(server.exitResult());
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveWait(undefined);
    }, timeoutMs);
    server.exited.then((result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveWait(result);
    });
  });
}

/**
 * Start the built server against a throwaway data directory and copied workspace.
 * No model provider credentials are supplied; tests must exercise HTTP surfaces
 * that do not require a real model call.
 */
export async function startTestServer(options = {}) {
  const temp = createTempLayout();
  if (typeof options.prepareWorkspace === 'function') {
    await options.prepareWorkspace(temp.workspaceDir);
  }
  const port = await freePort();
  const env = buildEnv({
    port,
    dataDir: temp.dataDir,
    workspaceDir: temp.workspaceDir,
    overrides: options.env
  });
  const server = spawnServer(env);
  const baseUrl = `http://127.0.0.1:${port}`;

  let health;
  try {
    health = await waitForReady(baseUrl, server, options.healthTimeoutMs);
  } catch (error) {
    await server.stop();
    removeTempLayout(temp);
    throw error;
  }

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await server.stop();
    removeTempLayout(temp);
  }

  async function request(path, init = {}) {
    const { token = TEST_AUTH_TOKEN, headers, body, ...rest } = init;
    const finalHeaders = new Headers(headers);
    if (token && !finalHeaders.has('authorization')) {
      finalHeaders.set('authorization', `Bearer ${token}`);
    }
    let payload = body;
    if (
      body !== undefined &&
      typeof body !== 'string' &&
      !(body instanceof Uint8Array) &&
      !(body instanceof ArrayBuffer) &&
      !(body instanceof URLSearchParams)
    ) {
      finalHeaders.set('content-type', 'application/json');
      payload = JSON.stringify(body);
    }
    return fetch(`${baseUrl}${path}`, { ...rest, headers: finalHeaders, body: payload });
  }

  async function seedConversation() {
    const response = await request('/api/conversations', { method: 'POST' });
    if (response.status !== 201) {
      throw new Error(`seedConversation failed: ${response.status} ${await response.text()}`);
    }
    const { id } = await response.json();
    return id;
  }

  return {
    baseUrl,
    port,
    env,
    token: TEST_AUTH_TOKEN,
    ...temp,
    server,
    health,
    output: () => server.output(),
    request,
    seedConversation,
    stop
  };
}

/**
 * Spawn the built server expecting startup to fail closed. Returns the exit
 * outcome and captured output; throws if the server keeps running.
 */
export async function expectStartupFailure(envOverrides = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const temp = createTempLayout();
  const port = await freePort();
  const env = buildEnv({
    port,
    dataDir: temp.dataDir,
    workspaceDir: temp.workspaceDir,
    overrides: envOverrides
  });
  const server = spawnServer(env);
  try {
    const outcome = await waitForExit(server, timeoutMs);
    if (!outcome) {
      throw new Error(
        `Server kept running after ${timeoutMs}ms instead of refusing to start.\n${server.output()}`
      );
    }
    return {
      exitCode: outcome.code,
      signal: outcome.signal,
      stdout: server.stdout(),
      stderr: server.stderr(),
      output: server.output()
    };
  } finally {
    await server.stop();
    removeTempLayout(temp);
  }
}
