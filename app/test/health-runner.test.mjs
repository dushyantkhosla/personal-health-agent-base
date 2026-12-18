import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const RUNNER_TOKEN = 'test-runner-token';
let server;
let tool;

function jsonResponse(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function createStubRunner() {
  return http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/run') {
        jsonResponse(res, 404, { ok: false, error: 'not found' });
        return;
      }
      if (req.headers['x-runner-token'] !== RUNNER_TOKEN) {
        jsonResponse(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      let code = '';
      try {
        code = JSON.parse(raw).code ?? '';
      } catch {
        jsonResponse(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      if (code.includes('STALL_BODY')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"ok":true,"stdout":"partial');
        // Intentionally never finish the body.
        return;
      }
      if (code.includes('PY_ERROR')) {
        jsonResponse(res, 200, {
          ok: false,
          exit_code: 1,
          timed_out: false,
          duration_ms: 1,
          stdout: '',
          stderr: 'Traceback (most recent call last):\nValueError: boom\n',
          truncated: { stdout: false, stderr: false }
        });
        return;
      }
      if (code.includes('LARGE_OUTPUT')) {
        jsonResponse(res, 200, {
          ok: true,
          exit_code: 0,
          timed_out: false,
          duration_ms: 1,
          stdout: `${'x'.repeat(100_250)}\n`,
          stderr: '',
          truncated: { stdout: false, stderr: false }
        });
        return;
      }
      jsonResponse(res, 200, {
        ok: true,
        exit_code: 0,
        timed_out: false,
        duration_ms: 1,
        stdout: '42\n',
        stderr: '',
        truncated: { stdout: false, stderr: false }
      });
    });
  });
}

before(async () => {
  server = createStubRunner();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  process.env.DATA_SCIENCE_RUNNER_URL = `http://127.0.0.1:${address.port}`;
  process.env.DATA_SCIENCE_RUNNER_TOKEN = RUNNER_TOKEN;

  const aliases = {};
  for (const name of ['@earendil-works/pi-durable', '@earendil-works/pi-schema']) {
    aliases[name] = fileURLToPath(import.meta.resolve(name));
  }
  const jiti = createJiti(import.meta.url, { moduleCache: false, alias: aliases });
  const mod = await jiti.import('../../workspace/extensions/health-runner.ts');
  const extension = mod.default;
  tool = extension.tools.find((candidate) => candidate.name === 'run_data_python');
  assert.ok(tool, 'health-runner extension must expose run_data_python');
});

after(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test(
  'stalled response body times out with the runner timeout error, not python_error',
  { timeout: 20_000 },
  async () => {
    const guard = Symbol('hung');
    let timer;
    const timeoutGuard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(guard), 13_000);
    });
    const run = tool.execute({ code: 'print("STALL_BODY")', timeout_secs: 1 });
    const result = await Promise.race([run, timeoutGuard]);
    clearTimeout(timer);

    assert.notEqual(result, guard, 'runner client hung on a stalled response body past its timeout bound');
    assert.equal(result.isError, true);
    assert.equal(result.details.error, 'runner_unreachable');
    assert.notEqual(result.details.error, 'python_error');
    const text = result.output.map((part) => part.text ?? '').join('\n');
    assert.match(text, /timed out after 11s/);
  }
);

test('normal runner responses are returned unchanged', async () => {
  const result = await tool.execute({ code: 'print(6 * 7)', timeout_secs: 5 });

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details, {
    tool: 'run_data_python',
    runner: 'data-science-runner',
    ok: true,
    exit_code: 0,
    timed_out: false,
    duration_ms: 1,
    truncated: false,
    mount: '/workspace/health-data (read-only)'
  });
  assert.equal(result.output.map((part) => part.text ?? '').join('\n'), '42');
});

test('large runner output is truncated as before', async () => {
  const result = await tool.execute({ code: 'print("LARGE_OUTPUT")', timeout_secs: 5 });

  assert.equal(result.isError, undefined);
  assert.equal(result.details.ok, true);
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.exit_code, 0);
  assert.equal('error' in result.details, false);
  assert.equal(
    result.output.map((part) => part.text ?? '').join('\n'),
    `${'x'.repeat(100_000)}\n… [output truncated at 100000 chars]`
  );
});

test('Python execution errors stay distinct from client timeouts in details', async () => {
  const result = await tool.execute({ code: 'raise ValueError("PY_ERROR")', timeout_secs: 5 });

  assert.equal(result.isError, true);
  assert.equal(result.details.error, 'python_error');
  assert.notEqual(result.details.error, 'runner_unreachable');
  assert.equal(result.details.ok, false);
  assert.equal(result.details.exit_code, 1);
  assert.match(result.output.map((part) => part.text ?? '').join('\n'), /ValueError: boom/);
});
