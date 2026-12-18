import type { ContentBlock, EntryRecord, Message } from '$lib/types';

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

/** Entries the transcript should render: keep all tool results so failures are inspectable. */
export function visibleTranscriptEntries(entries: ReadonlyArray<EntryRecord>): EntryRecord[] {
  return entries.filter((entry) => {
    if (entry.kind === 'pi.system') return false;
    const message = entry.model?.[0];
    if (message?.role === 'assistant') {
      return Boolean(messageText(message) || message.errorMessage);
    }
    return true;
  });
}

export function toolResultText(message: Message | undefined): string {
  if (!message) return '';
  const raw = messageText(message) || (typeof message.content === 'string' ? message.content : '');
  const text = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  if (text) return text;
  if (Array.isArray(message.content) && message.content.length > 0) {
    try {
      return JSON.stringify(message.content, null, 2);
    } catch {
      return String(message.content);
    }
  }
  return '';
}

export function toolResultDetailsText(message: Message | undefined): string {
  const details = message?.details;
  if (details === undefined || details === null) return '';
  if (typeof details === 'string') return details;
  try {
    return JSON.stringify(details, null, 2) ?? String(details);
  } catch {
    return String(details);
  }
}

export function isToolResultError(message: Message | undefined): boolean {
  if (!message) return false;
  if (message.isError === true || Boolean(message.errorMessage)) return true;
  const details = message.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false;
  const record = details as Record<string, unknown>;
  return (
    (typeof record.error === 'string' && record.error.trim().length > 0) ||
    record.status === 'error'
  );
}

export function toolResultPreview(message: Message | undefined): string {
  const source = toolResultText(message) || message?.errorMessage || '';
  const line = source
    .split(/\r?\n/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
