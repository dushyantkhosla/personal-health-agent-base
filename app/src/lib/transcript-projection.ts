import type { ContentBlock } from './types.ts';

/**
 * Single definition of what message content says as text.
 *
 * `plainText` is for the chat transcript and conversation titles: text blocks
 * only, newline-joined and trimmed at the edges.
 * `indexedText` is for History search: text and thinking blocks verbatim,
 * tool calls and images as markers, empty results dropped.
 * String content passes through unchanged in both projections.
 */

function objectBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (part): part is ContentBlock => Boolean(part) && typeof part === 'object'
  );
}

export function plainText(content: unknown): string {
  if (typeof content === 'string') return content;
  return objectBlocks(content)
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();
}

export function indexedText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const block = part as Record<string, unknown>;
      if (block.type === 'text' || block.type === 'thinking') {
        return String(block.text ?? block.thinking ?? '');
      }
      if (block.type === 'toolCall') {
        return `[tool ${String(block.name)}] ${JSON.stringify(block.arguments ?? {})}`;
      }
      if (block.type === 'image') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}
