import { json } from '@sveltejs/kit';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Cursor } from '@earendil-works/pi-durable';
import { getConversation } from '$lib/server/conversations';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

type TraceCursor = { after: number; order: 'ascending' };

function encodeCursor(cursor: Cursor): string | undefined {
  const { after } = cursor;
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return undefined;
  return Buffer.from(JSON.stringify({ after, order: 'ascending' })).toString('base64url');
}

/** Single opaque cursor form: canonical base64url of {"after":<n>,"order":"ascending"}. */
function decodeCursor(raw: string | null): TraceCursor | undefined | null {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const decoded = Buffer.from(trimmed, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as { after?: unknown; order?: unknown };
  if (typeof value.after !== 'number' || !Number.isSafeInteger(value.after) || value.after < 0) {
    return null;
  }
  if (value.order !== 'ascending') return null;
  return { after: value.after, order: 'ascending' };
}

/**
 * Read-only transcript window for a conversation, including task-owned child
 * conversations that are hidden from the main sidebar. Used to inspect
 * specialist sub-agent tool details/traces when a tool result exposes its child ID.
 *
 * Windows are 100 entries in ascending order. Pass the previous window's
 * `nextCursor` as `?cursor=` to continue until the end of the transcript.
 */
export const GET: RequestHandler = async ({ params, url }) => {
  const runtime = await getRuntime();
  const conversation = await getConversation(runtime, params.id);
  if (!conversation) return json({ error: 'Conversation not found' }, { status: 404 });

  const cursor = decodeCursor(url.searchParams.get('cursor'));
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
    ...(next ? { nextCursor: next } : {})
  });
};
