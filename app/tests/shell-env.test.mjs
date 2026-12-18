import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createAgentExecutionEnv, createShellEnv } from '../src/lib/server/agent/shell-env.ts';

const workspaceDir = fileURLToPath(new URL('../../workspace', import.meta.url));

async function runShell(env, command, options = {}) {
  let output = '';
  const result = await env.exec(
    command,
    {
      ...(options.env ? { env: options.env } : {}),
      inheritEnv: true,
      onOutput: (text) => {
        output += text;
      }
    },
    BACKGROUND_CONTEXT
  );
  assert.equal(result.ok, true, result.ok ? undefined : String(result.error?.message ?? result.error));
  return { exitCode: result.value.exitCode, output };
}

test('shell commands do not receive secret-looking variables from the server process', async () => {
  const secretName = 'TICKET3_SECRET_LOOKING_API_KEY';
  const secretValue = 'sk-ticket3-should-never-reach-shell';
  const previous = process.env[secretName];
  process.env[secretName] = secretValue;

  try {
    const env = createAgentExecutionEnv({ cwd: workspaceDir, workspaceDir });
    const { exitCode, output } = await runShell(env, 'env');
    assert.equal(exitCode, 0, output);
    assert.equal(output.includes(secretValue), false, `secret value leaked into shell:\n${output}`);
    assert.equal(
      new RegExp(`^${secretName}=`, 'm').test(output),
      false,
      `secret variable leaked into shell:\n${output}`
    );
    assert.match(output, /^PATH=/m, 'PATH should be present in the shell');
    assert.match(output, /^HOME=/m, 'HOME should be present in the shell');
  } finally {
    if (previous === undefined) delete process.env[secretName];
    else process.env[secretName] = previous;
  }
});

test('caller-supplied env cannot smuggle secrets or override whitelisted values', async () => {
  const env = createAgentExecutionEnv({ cwd: workspaceDir, workspaceDir });
  const expected = createShellEnv(workspaceDir);
  const secretName = 'CALLER_SUPPLIED_SHELL_SECRET';
  const secretValue = 'sk-caller-supplied-should-never-reach-shell';
  const { exitCode, output } = await runShell(env, 'env', {
    env: {
      [secretName]: secretValue,
      PATH: '/caller/override/bin',
      HOME: '/caller/override/home'
    }
  });
  assert.equal(exitCode, 0, output);
  assert.equal(output.includes(secretValue), false, `caller secret leaked into shell:\n${output}`);
  assert.equal(
    new RegExp(`^${secretName}=`, 'm').test(output),
    false,
    `caller variable leaked into shell:\n${output}`
  );
  const lines = output.split('\n');
  assert.ok(lines.includes(`PATH=${expected.PATH}`), `whitelist PATH should win:\n${output}`);
  assert.ok(lines.includes(`HOME=${expected.HOME}`), `whitelist HOME should win:\n${output}`);
  assert.equal(lines.includes('PATH=/caller/override/bin'), false);
  assert.equal(lines.includes('HOME=/caller/override/home'), false);
});

test('PATH-based scripts and ordinary commands still work in the shell', async () => {
  const env = createAgentExecutionEnv({ cwd: workspaceDir, workspaceDir });

  const wordCount = await runShell(env, `printf 'one two three' | word-count`);
  assert.equal(wordCount.exitCode, 0, wordCount.output);
  assert.equal(wordCount.output.trim(), '3');

  const echo = await runShell(env, 'echo hello');
  assert.equal(echo.exitCode, 0, echo.output);
  assert.equal(echo.output.trim(), 'hello');
});
