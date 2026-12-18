import { json } from '@sveltejs/kit';
import { getConversation } from '$lib/server/conversations';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

// Explicit ingestion caps so accidental pastes cannot bloat the append-only
// transcript or its per-submission identifier index.
const MAX_MESSAGE_CHARS = 32 * 1024;
const MAX_REQUEST_ID_CHARS = 128;

export const POST: RequestHandler = async ({ params, request }) => {
  const runtime = await getRuntime();
  const conversation = await getConversation(runtime, params.id);
  if (!conversation) return json({ error: 'Conversation not found' }, { status: 404 });

  const body = (await request.json().catch(() => ({}))) as {
    content?: unknown;
    whenBusy?: unknown;
    requestId?: unknown;
  };
  const content = typeof body.content === 'string' ? body.content : '';
  if (!content.trim()) return json({ error: 'Message content is required' }, { status: 400 });
  if (content.length > MAX_MESSAGE_CHARS) {
    return json(
      { error: `Message content must be at most ${MAX_MESSAGE_CHARS} characters` },
      { status: 413 }
    );
  }

  // whenBusy is native Pi Durable concurrency: "steer" joins the running
  // turn, "followUp" queues and starts the next run. No custom lock queue.
  const whenBusy = body.whenBusy === 'steer' ? 'steer' : 'followUp';
  const requestId = typeof body.requestId === 'string' && body.requestId ? body.requestId : undefined;
  if (requestId !== undefined && requestId.length > MAX_REQUEST_ID_CHARS) {
    return json(
      { error: `Request ID must be at most ${MAX_REQUEST_ID_CHARS} characters` },
      { status: 413 }
    );
  }

  try {
    const submission = await conversation.submit(
      { type: 'input', content, whenBusy, ...(requestId ? { requestId } : {}) },
      BACKGROUND_CONTEXT
    );
    return json({ id: submission.id }, { status: 202 });
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 409 }
    );
  }
};
