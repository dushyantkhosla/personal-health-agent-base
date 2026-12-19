import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexedText, plainText, titleText } from '../src/lib/transcript-projection.ts';

// Characterisation corpus pinning the pre-refactor message-text bytes:
// plain text for the transcript/titles (former messages.ts + conversations.ts
// extractors) and indexed text for History search (former memory.ts extractor).

test('string content passes through untrimmed in both projections', () => {
  const content = '  keep leading and trailing\n';
  assert.equal(plainText(content), content);
  assert.equal(indexedText(content), content);
});

test('non-array, non-string content projects to empty text', () => {
  for (const content of [undefined, null, 42, true, { type: 'text', text: 'ignored' }]) {
    assert.equal(plainText(content), '');
    assert.equal(indexedText(content), '');
  }
});

test('plain text joins text blocks with newlines trimmed at the edges', () => {
  const content = [
    { type: 'text', text: '  first  ' },
    { type: 'thinking', thinking: 'ignored by plain text' },
    { type: 'text', text: 'second' },
    { type: 'text' },
    { type: 'text', text: '' },
    { type: 'text', text: 'third' }
  ];
  assert.equal(plainText(content), 'first  \nsecond\n\n\nthird');
});

test('plain text ignores non-text blocks and whitespace-only results become empty', () => {
  assert.equal(
    plainText([
      { type: 'thinking', thinking: 'deliberation' },
      { type: 'toolCall', name: 'search_history', arguments: { query: 'x' } },
      { type: 'image', source: { type: 'base64', data: 'abc' } },
      { type: 'unknown', text: 'do not render' }
    ]),
    ''
  );
  assert.equal(plainText([{ type: 'text', text: '   \n  ' }]), '');
});

test('empty text blocks leave blank lines in plain text but are dropped from indexed text', () => {
  const content = [
    { type: 'text', text: 'alpha' },
    { type: 'text', text: '' },
    { type: 'text' },
    { type: 'text', text: 'omega' }
  ];
  assert.equal(plainText(content), 'alpha\n\n\nomega');
  assert.equal(indexedText(content), 'alpha\nomega');
});

test('indexed text keeps text and thinking blocks verbatim and untrimmed', () => {
  const content = [
    { type: 'text', text: 'visible' },
    { type: 'thinking', thinking: 'reasoned' },
    { type: 'thinking', text: 'thinking text', thinking: 'unused fallback' },
    { type: 'thinking', text: '', thinking: 'empty text wins over fallback' },
    { type: 'text', thinking: 'fallback from thinking' },
    { type: 'thinking' },
    { type: 'text' },
    { type: 'text', text: '  spaced  ' }
  ];
  assert.equal(
    indexedText(content),
    'visible\nreasoned\nthinking text\nfallback from thinking\n  spaced  '
  );
});

test('indexed text renders tool calls and images as markers', () => {
  const content = [
    { type: 'toolCall', name: 'search_history', arguments: { query: 'needle', limit: 5 } },
    { type: 'toolCall', name: 'ping' },
    { type: 'image', source: { type: 'base64', data: 'abc' } },
    { type: 'image' }
  ];
  assert.equal(
    indexedText(content),
    '[tool search_history] {"query":"needle","limit":5}\n[tool ping] {}\n[image]\n[image]'
  );
});

test('unknown blocks and null or non-object parts are dropped by both projections', () => {
  const content = [
    null,
    undefined,
    false,
    0,
    'stray string',
    { type: 'unknown', text: 'drop me' },
    { type: 'toolCall', name: 'ignored_by_plain', arguments: {} },
    { type: 'text', text: 'kept' },
    []
  ];
  assert.equal(plainText(content), 'kept');
  assert.equal(indexedText(content), '[tool ignored_by_plain] {}\nkept');
  assert.equal(
    indexedText([null, 1, 'x', { type: 'unknown' }, { type: 'image', text: 'not text' }]),
    '[image]'
  );
});

test('only unknown blocks project to empty text', () => {
  const content = [{ type: 'audio', text: 'not rendered' }];
  assert.equal(plainText(content), '');
  assert.equal(indexedText(content), '');
});

// Title characterisation: titles keep the former messageText selector, which
// accepted any object block carrying a `text` property regardless of `type`.

test('title text passes string content through untrimmed and blanks non-array content', () => {
  const content = '  keep leading and trailing\n';
  assert.equal(titleText(content), content);
  for (const other of [undefined, null, 42, true, { type: 'text', text: 'ignored' }]) {
    assert.equal(titleText(other), '');
  }
});

test('title text includes non-text-type blocks that carry a text property', () => {
  const content = [
    { type: 'text', text: '  First   block  ' },
    { type: 'thinking', text: 'internal reasoning' },
    { type: 'toolCall', text: 'visible tool text' },
    { type: 'unknown', text: '' },
    { type: 'text', text: 'second block' }
  ];
  assert.equal(
    titleText(content),
    '  First   block   internal reasoning visible tool text  second block'
  );
});

test('title text ignores blocks without a text property but keeps join placeholders', () => {
  assert.equal(
    titleText([
      { type: 'text', thinking: 'no text property' },
      { type: 'thinking', thinking: 'hidden' },
      { type: 'text', text: 'shown' }
    ]),
    '  shown'
  );
  assert.equal(
    titleText([
      null,
      'stray',
      { type: 'text', text: 42 },
      { type: 'text', text: null },
      { type: 'text', text: 'end' }
    ]),
    '  42  end'
  );
});
