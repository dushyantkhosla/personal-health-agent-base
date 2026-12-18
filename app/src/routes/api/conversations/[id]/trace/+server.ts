import { json } from '@sveltejs/kit';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Cursor } from '@earendil-works/pi-durable';
import { getConversation } from '$lib/server/conversations';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

type TraceCursor = { after: number; order: 'ascending' };

function encodeCursor(cursor: Cursor): string | undefined {
  const { after } = cursor;
  if (typeof after !== 'number' || !Number.isSafeInteger(after)) return undefined;
  return Buffer.from(JSON.stringify({ after, order: 'ascending' })).toString('base64url');
}

function decodeCandidate(raw: string): TraceCursor | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let parsed: unknown;
  if (/^\d+$/.test(trimmed)) {
    parsed = Number(trimmed);
  } else {
    let text = trimmed;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) {
      try {
        const decoded = Buffer.from(trimmed, 'base64url').toString('utf8');
        if (decoded.startsWith('{') || decoded.startsWith('"') || /^\d+$/.test(decoded.trim())) {
          text = decoded;
        }
      } catch {
        // Fall through to JSON.parse of the original value.
      }
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  // Accept a JSON-encoded string cursor token as well as a raw JSON cursor object.
  if (typeof parsed === 'string') return decodeCandidate(parsed);
  if (typeof parsed === 'number') {
    if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
    return { after: parsed, order: 'ascending' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const value = parsed as { after?: unknown; order?: unknown };
  if (typeof value.after !== 'number' || !Number.isSafeInteger(value.after) || value.after < 0) {
    return undefined;
  }
  if (value.order !== undefined && value.order !== 'ascending') return undefined;
  return { after: value.after, order: 'ascending' };
}

function parseCursor(cursorParam: string | null, afterParam: string | null): TraceCursor | undefined | null {
  const raw = cursorParam ?? afterParam;
  if (raw === null) return undefined;
  if (!raw.trim()) return undefined;
  return decodeCandidate(raw) ?? null;
}

/**
 * Read-only transcript window for a conversation, including task-owned child
 * conversations that are hidden from the main sidebar. Used by the UI to inspect
 * specialist sub-agent tool details/traces when a tool result exposes its child ID.
 *
 * Windows are 100 entries in ascending order. Pass the previous window's `next`
 * cursor as `?cursor=` to continue until the end of the transcript.
 */
export const GET: RequestHandler = async ({ params, url }) => {
  const runtime = await getRuntime();
  const conversation = await getConversation(runtime, params.id);
  if (!conversation) return json({ error: 'Conversation not found' }, { status: 404 });

  const cursor = parseCursor(url.searchParams.get('cursor'), url.searchParams.get('after'));
  if (cursor === null) return json({ error: 'Invalid cursor' }, { status: 400 });

  const page = await conversation.entries(
    { order: 'ascending' },
    100,
    cursor,
    BACKGROUND_CONTEXT
  );
  const entries = page.items
    .filter((entry) => entry.kind !== 'pi.system')
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      byTaskId: entry.byTaskId,
      model: entry.model
    }));
  const next = page.next ? encodeCursor(page.next) : undefined;
  return json({
    id: conversation.id,
    entries,
    ...(next ? { next, nextCursor: next } : {})
  });
};
