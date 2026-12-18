import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createAgentExecutionEnv } from '../src/lib/server/agent/shell-env.ts';

const workspaceDir = fileURLToPath(new URL('../../workspace', import.meta.url));

async function runShell(env, command) {
  let output = '';
  const result = await env.exec(
    command,
    {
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

test('PATH-based scripts and ordinary commands still work in the shell', async () => {
  const env = createAgentExecutionEnv({ cwd: workspaceDir, workspaceDir });

  const wordCount = await runShell(env, `printf 'one two three' | word-count`);
  assert.equal(wordCount.exitCode, 0, wordCount.output);
  assert.equal(wordCount.output.trim(), '3');

  const echo = await runShell(env, 'echo hello');
  assert.equal(echo.exitCode, 0, echo.output);
  assert.equal(echo.output.trim(), 'hello');
});
