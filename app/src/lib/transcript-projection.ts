import type { ContentBlock } from './types.ts';

/**
 * Shared definitions of what message content says as text.
 *
 * `plainText` is for the chat transcript: text blocks only, newline-joined
 * and trimmed at the edges.
 * `indexedText` is for History search: text and thinking blocks verbatim,
 * tool calls and images as markers, empty results dropped.
 * `titleText` preserves the conversation-title selector: any object block
 * carrying a `text` property regardless of type, space-joined.
 * String content passes through unchanged in all three projections.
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
  return objectBlocks(content)
    .map((block) => {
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

/** Legacy title selector: any object block with a `text` property, joined by spaces. */
export function titleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) =>
      part && typeof part === 'object' && 'text' in part
        ? String((part as { text?: unknown }).text ?? '')
        : ''
    )
    .join(' ');
}
