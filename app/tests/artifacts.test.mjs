import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'artifact-test-token';

let server;
let baseUrl;
let tempDir;
let serverLogs = '';
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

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

function requestArtifact(path, search = '') {
  return fetch(`${baseUrl}/api/artifacts/${path}${search}`, {
    headers: { authorization: `Bearer ${TOKEN}` }
  });
}

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'artifact-response-test-'));
  const workspace = join(tempDir, 'workspace');
  const artifacts = join(workspace, 'artifacts');
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'report.html'), '<!doctype html><title>Report</title>');
  await writeFile(join(artifacts, 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await writeFile(join(artifacts, 'notes.md'), '# Notes\n');
  await writeFile(join(artifacts, 'summary.txt'), 'plain text\n');
  await writeFile(join(artifacts, 'report.pdf'), '%PDF-1.4\n');
  await writeFile(join(artifacts, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const oversized = await open(join(artifacts, 'too-large.bin'), 'w');
  await oversized.truncate(MAX_ARTIFACT_BYTES + 1);
  await oversized.close();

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

test('HTML and SVG artifacts are always served as attachments, even when inline is requested', async () => {
  for (const name of ['report.html', 'chart.svg']) {
    for (const search of ['', '?inline=1']) {
      const response = await requestArtifact(name, search);
      assert.equal(response.status, 200, `${name}${search} status`);
      assert.match(
        response.headers.get('content-disposition') ?? '',
        /^attachment;/,
        `${name}${search} should be an attachment`
      );
      await response.body?.cancel();
    }
  }
});

test('artifact file responses carry a sandboxing Content-Security-Policy header', async () => {
  const names = ['report.html', 'chart.svg', 'notes.md', 'summary.txt', 'report.pdf', 'photo.png'];
  for (const name of names) {
    const response = await requestArtifact(name);
    assert.equal(response.status, 200, `${name} status`);
    const csp = response.headers.get('content-security-policy');
    assert.ok(csp, `${name} should include a Content-Security-Policy header`);
    const directives = csp.split(';').map((directive) => directive.trim().toLowerCase());
    assert.ok(
      directives.some((directive) => directive === 'sandbox' || directive.startsWith('sandbox ')),
      `${name} CSP should include the sandbox directive, got: ${csp}`
    );
    await response.body?.cancel();
  }
});

test('artifacts above the 50 MiB cap are refused with a clear 413 response', async () => {
  const response = await requestArtifact('too-large.bin');
  assert.equal(response.status, 413, `oversized artifact status (logs: ${serverLogs})`);
  const body = await response.json();
  assert.equal(typeof body.error, 'string');
  assert.match(body.error, /too large/i);
  assert.equal(body.maxBytes, MAX_ARTIFACT_BYTES);
  assert.equal(body.size, MAX_ARTIFACT_BYTES + 1);
});

test('ordinary artifacts keep inline and download behavior', async () => {
  const expectedTypes = {
    'notes.md': 'text/markdown; charset=utf-8',
    'summary.txt': 'text/plain; charset=utf-8',
    'report.pdf': 'application/pdf',
    'photo.png': 'image/png'
  };

  for (const [name, contentType] of Object.entries(expectedTypes)) {
    const download = await requestArtifact(name);
    assert.equal(download.status, 200, `${name} status`);
    assert.equal(download.headers.get('content-type'), contentType, `${name} content-type`);
    assert.match(
      download.headers.get('content-disposition') ?? '',
      /^attachment;/,
      `${name} default disposition`
    );
    await download.body?.cancel();

    const inline = await requestArtifact(name, '?inline=1');
    assert.equal(inline.status, 200, `${name}?inline=1 status`);
    assert.match(
      inline.headers.get('content-disposition') ?? '',
      /^inline;/,
      `${name}?inline=1 disposition`
    );
    await inline.body?.cancel();
  }
});
