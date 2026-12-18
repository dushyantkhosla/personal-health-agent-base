import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_DIR } from './harness.js';

test('compose binds the published host port to loopback by default', () => {
  const compose = readFileSync(join(REPO_DIR, 'docker-compose.yml'), 'utf8');
  const portLine = compose
    .split('\n')
    .find((line) => /^\s*-\s*["']?[^#]*:3000["']?\s*(?:#.*)?$/.test(line));
  assert.ok(portLine, 'docker-compose.yml should publish container port 3000');

  const mapping = portLine
    .trim()
    .replace(/^-\s*/, '')
    .replace(/\s*#.*$/, '')
    .replace(/^["']|["']$/g, '');
  const match = mapping.match(/^\$\{([A-Z][A-Z0-9_]*):-([^}]+)\}:(.+):3000$/);
  assert.ok(
    match,
    `host binding should use an operator-configurable variable with a default: ${mapping}`
  );

  const [, variable, defaultHost] = match;
  assert.equal(defaultHost, '127.0.0.1', `published port should default to loopback: ${mapping}`);

  const envExample = readFileSync(join(REPO_DIR, '.env.example'), 'utf8');
  assert.match(
    envExample,
    new RegExp(`^#?\\s*${variable}=`, 'm'),
    `.env.example should document how to opt out via ${variable}`
  );
});
