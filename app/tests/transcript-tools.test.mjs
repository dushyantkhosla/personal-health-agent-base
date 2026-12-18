import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isToolResultError,
  toolResultDetailsText,
  toolResultText,
  visibleTranscriptEntries
} from '../src/lib/messages.ts';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const previousNodeEnv = process.env.NODE_ENV;
let vite;
let render;
let ToolResultRow;

before(async () => {
  process.env.NODE_ENV = 'production';
  const [{ createServer }, { svelte, vitePreprocess }, svelteServer] = await Promise.all([
    import('vite'),
    import('@sveltejs/vite-plugin-svelte'),
    import('svelte/server')
  ]);
  render = svelteServer.render;
  vite = await createServer({
    root: APP_ROOT,
    configFile: false,
    logLevel: 'error',
    mode: 'production',
    plugins: [svelte({ preprocess: vitePreprocess() })],
    resolve: {
      alias: { $lib: fileURLToPath(new URL('../src/lib', import.meta.url)) }
    },
    server: { middlewareMode: true },
    appType: 'custom'
  });
  const mod = await vite.ssrLoadModule('/src/lib/components/ToolResultRow.svelte');
  ToolResultRow = mod.default;
});

after(async () => {
  await vite?.close();
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

test('visible transcript entries keep non-chart tool results and errors', () => {
  const entries = [
    { id: 1, conversationId: 1, kind: 'pi.system', model: [{ role: 'system', content: '' }] },
    { id: 2, conversationId: 1, kind: 'pi.user', model: [{ role: 'user', content: 'hello' }] },
    {
      id: 3,
      conversationId: 1,
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolName: 'run_data_python',
          content: [{ type: 'text', text: 'Traceback: boom' }],
          details: { tool: 'run_data_python', ok: false, error: 'python_error' },
          isError: true
        }
      ]
    },
    {
      id: 4,
      conversationId: 1,
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolName: 'search_history', content: 'No matching history.' }]
    },
    {
      id: 5,
      conversationId: 1,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: '' }] }]
    },
    {
      id: 6,
      conversationId: 1,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', errorMessage: 'model failed' }]
    },
    {
      id: 7,
      conversationId: 1,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }]
    }
  ];

  assert.deepEqual(
    visibleTranscriptEntries(entries).map((entry) => entry.id),
    [2, 3, 4, 6, 7]
  );
});

test('tool result text and status are readable for plain and error results', () => {
  const plain = {
    role: 'toolResult',
    toolName: 'run_python',
    content: [
      { type: 'text', text: '  first line  ' },
      { type: 'text', text: 'second line' }
    ]
  };
  assert.equal(toolResultText(plain), 'first line\nsecond line');
  assert.equal(isToolResultError(plain), false);

  const failed = {
    role: 'toolResult',
    toolName: 'run_data_python',
    content: [{ type: 'text', text: 'Traceback (most recent call last):\nValueError: boom' }],
    details: { tool: 'run_data_python', ok: false, error: 'python_error' },
    isError: true
  };
  assert.match(toolResultText(failed), /ValueError: boom/);
  assert.equal(isToolResultError(failed), true);
  const detailsText = toolResultDetailsText(failed);
  assert.equal(JSON.parse(detailsText).error, 'python_error');
  assert.equal(toolResultDetailsText({ role: 'toolResult' }), '');
});

test('an error tool result renders as an expandable transcript row', () => {
  const message = {
    role: 'toolResult',
    toolName: 'run_data_python',
    content: [{ type: 'text', text: 'Traceback (most recent call last):\nValueError: boom' }],
    details: { tool: 'run_data_python', ok: false, error: 'python_error' },
    isError: true
  };
  const { body } = render(ToolResultRow, { props: { message } });
  assert.match(body, /<details/);
  assert.match(body, /run_data_python/);
  assert.match(body, /ValueError: boom/);
  assert.match(body, /python_error/);
  assert.match(body, /error/i);
});

test('a plain tool result renders its output in the transcript row', () => {
  const message = {
    role: 'toolResult',
    toolName: 'search_history',
    content: 'No matching history.'
  };
  const { body } = render(ToolResultRow, { props: { message } });
  assert.match(body, /search_history/);
  assert.match(body, /No matching history\./);
});
