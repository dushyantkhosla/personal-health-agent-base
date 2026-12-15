import { json } from '@sveltejs/kit';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { getConversation } from '$lib/server/conversations';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

/**
 * Read-only transcript window for a conversation, including task-owned child
 * conversations that are hidden from the main sidebar. Used by the UI to inspect
 * specialist sub-agent tool details/traces when a tool result exposes its child ID.
 */
export const GET: RequestHandler = async ({ params }) => {
  const runtime = await getRuntime();
  const conversation = await getConversation(runtime, params.id);
  if (!conversation) return json({ error: 'Conversation not found' }, { status: 404 });

  const page = await conversation.entries(
    { order: 'ascending' },
    100,
    undefined,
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
  return json({ id: conversation.id, entries });
};
