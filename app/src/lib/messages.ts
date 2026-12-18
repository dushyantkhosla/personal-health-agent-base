import type { ContentBlock, Message } from '$lib/types';

function blocks(message: Message | undefined): ContentBlock[] {
  if (!message || !Array.isArray(message.content)) return [];
  return message.content.filter((block): block is ContentBlock => Boolean(block) && typeof block === 'object');
}

export function messageText(message: Message | undefined): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return blocks(message)
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();
}

export function inboxText(item: { content?: unknown }): string {
  const content = item.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: string }).text) : ''))
      .join(' ');
  }
  return typeof content === 'object' && content !== null ? JSON.stringify(content) : '';
}
