import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
const LARGE_ARTIFACT_BYTES = 48 * 1024 * 1024;

function serverRssBytes() {
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)], { encoding: 'utf8' }).trim()) * 1024;
}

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
  await writeFile(join(artifacts, 'empty.txt'), '');
  await mkdir(join(artifacts, 'nested', 'deep'), { recursive: true });
  await writeFile(join(artifacts, 'nested', 'deep', 'inner.txt'), 'nested content\n');
  await symlink(join(artifacts, 'nested', 'deep', 'inner.txt'), join(artifacts, 'inside-link.txt'));
  await symlink(join(artifacts, 'report.html'), join(artifacts, 'inside-html-link.txt'));
  const outside = join(tempDir, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.txt'), 'outside secret\n');
  await symlink(join(outside, 'secret.txt'), join(artifacts, 'escape.txt'));
  await symlink(outside, join(artifacts, 'escape-dir'));
  const large = await open(join(artifacts, 'large.bin'), 'w');
  const largeChunk = Buffer.alloc(1024 * 1024, 0x61);
  for (let i = 0; i < LARGE_ARTIFACT_BYTES / largeChunk.length; i++) {
    await large.write(largeChunk);
  }
  await large.close();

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

test('small artifacts download byte-for-byte identical with matching Content-Length', async () => {
  const fixtures = {
    'notes.md': Buffer.from('# Notes\n'),
    'summary.txt': Buffer.from('plain text\n'),
    'report.pdf': Buffer.from('%PDF-1.4\n'),
    'photo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    'report.html': Buffer.from('<!doctype html><title>Report</title>'),
    'chart.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    'empty.txt': Buffer.alloc(0)
  };

  for (const [name, expected] of Object.entries(fixtures)) {
    const response = await requestArtifact(name);
    assert.equal(response.status, 200, `${name} status`);
    assert.equal(response.headers.get('content-length'), String(expected.length), `${name} content-length`);
    const body = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(body, expected, `${name} bytes`);
  }
});

test('large artifacts stream with matching Content-Length without buffering the whole file', async () => {
  const baselineRss = serverRssBytes();
  let maxRss = baselineRss;
  const response = await requestArtifact('large.bin');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(LARGE_ARTIFACT_BYTES));
  maxRss = Math.max(maxRss, serverRssBytes());

  let bytesRead = 0;
  const hash = createHash('sha256');
  const reader = response.body.getReader();
  let chunkCount = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.length;
    hash.update(value);
    chunkCount += 1;
    if (chunkCount % 16 === 0) maxRss = Math.max(maxRss, serverRssBytes());
  }

  assert.equal(bytesRead, LARGE_ARTIFACT_BYTES, 'bytes actually sent should match Content-Length');
  assert.equal(
    hash.digest('hex'),
    'fcaf3b489c7a30d4914c93ef4cb4cb7e5e59acd52a68285effc8ab9f1d793d92',
    'large artifact bytes should be intact'
  );
  const memoryDelta = maxRss - baselineRss;
  assert.ok(
    memoryDelta < LARGE_ARTIFACT_BYTES,
    `server memory grew by ${memoryDelta} bytes while downloading ${LARGE_ARTIFACT_BYTES} bytes`
  );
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

test('symlinks inside artifacts pointing outside are refused', async () => {
  for (const path of ['escape.txt', 'escape-dir/secret.txt']) {
    const response = await requestArtifact(path);
    assert.equal(response.status, 400, `${path} should be refused`);
    const body = await response.json();
    assert.equal(body.error, 'Invalid path');
  }
});

test('symlinks inside artifacts that stay inside are allowed with resolved target metadata', async () => {
  const text = await requestArtifact('inside-link.txt');
  assert.equal(text.status, 200);
  assert.equal(await text.text(), 'nested content\n');
  assert.equal(text.headers.get('content-type'), 'text/plain; charset=utf-8');

  const html = await requestArtifact('inside-html-link.txt', '?inline=1');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(html.headers.get('content-disposition') ?? '', /^attachment;/);
  await html.body?.cancel();
});

test('ordinary nested artifact paths keep working', async () => {
  const response = await requestArtifact('nested/deep/inner.txt');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'nested content\n');
});

test('lexical traversal attempts are refused', async () => {
  const attempts = [
    '..%2F..%2Foutside%2Fsecret.txt',
    '%2e%2e%2f%2e%2e%2foutside%2fsecret.txt',
    'nested%2F..%2F..%2F..%2Foutside%2Fsecret.txt',
    '%2e%2e/%2e%2e/outside/secret.txt'
  ];
  for (const attempt of attempts) {
    const response = await requestArtifact(attempt);
    assert.ok(
      response.status === 400 || response.status === 404,
      `${attempt} should be refused, got ${response.status}`
    );
    const text = await response.text();
    if (response.status === 400) {
      assert.equal(JSON.parse(text).error, 'Invalid path');
    }
    assert.ok(!text.includes('outside secret'), `${attempt} must not leak contents`);
  }
});
