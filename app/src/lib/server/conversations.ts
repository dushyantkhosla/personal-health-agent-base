import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  Conversation,
  ConversationId,
  Cursor,
  EntryId
} from '@earendil-works/pi-durable';
import type { AgentRuntime } from './agent/harness';

type ChatMessage = { role?: string; content?: unknown; timestamp?: number };

type CachedSummary = {
  latestEntryId: EntryId | undefined;
  title: string;
  updatedAt: number;
};

const TITLE_PAGE_SIZE = 10;
const summaryCaches = new WeakMap<AgentRuntime, Map<ConversationId, CachedSummary>>();

function summaryCacheFor(runtime: AgentRuntime): Map<ConversationId, CachedSummary> {
  let cache = summaryCaches.get(runtime);
  if (!cache) {
    cache = new Map();
    summaryCaches.set(runtime, cache);
  }
  return cache;
}

export type ConversationSummary = {
  id: ConversationId;
  title: string;
  updatedAt: number;
  parentId?: number;
};

export async function createAgentConversation(runtime: AgentRuntime): Promise<Conversation> {
  // The user-facing orchestrator must delegate to specialist sub-agents instead of doing
  // research, code-sandbox work, or chart publishing directly. Ownerless conversations remove
  // these specialist-only extensions; task-owned children replace the inherited edit via
  // configure() and re-enable only what their role allows.
  const snapshot = runtime.registry.snapshot();
  const specialistOnly = ['health-research', 'health-charts', 'health-python', 'health-runner', 'codemode']
    .map((name) => snapshot.extension(name))
    .filter((extension): extension is NonNullable<typeof extension> => extension !== undefined);
  return runtime.harness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      agent: {
        model: { provider: runtime.modelProvider, modelId: runtime.modelId },
        cwd: runtime.workspaceDir,
        ...(specialistOnly.length ? { extensions: { remove: specialistOnly } } : {})
      }
    },
    BACKGROUND_CONTEXT
  );
}

export async function getConversation(runtime: AgentRuntime, rawId: string): Promise<Conversation | undefined> {
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  return runtime.harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
}

export async function listConversations(runtime: AgentRuntime): Promise<ConversationSummary[]> {
  const summaries: ConversationSummary[] = [];
  const cache = summaryCacheFor(runtime);
  let cursor: Cursor | undefined;
  // Page through all conversations so hiding task-owned child threads cannot push older user
  // threads out of the first scan page.
  while (summaries.length < 200) {
    const page = await runtime.harness.commit(async (tx) => {
      const scan = await tx.scanConversations({ order: 'descending' }, 200, cursor);
      const visible = scan.items
        .filter((record) => record.owner === undefined)
        .slice(0, 200 - summaries.length);
      const candidates: Array<{
        record: (typeof scan.items)[number];
        latestEntryId: EntryId | undefined;
      }> = [];
      // Like the history indexer, the Session caches each conversation's newest entry ID, so
      // checking whether a summary is stale costs no transcript reads.
      for (const record of visible) {
        candidates.push({ record, latestEntryId: await tx.latestEntryId(record.id) });
      }
      return { candidates, next: scan.next };
    }, BACKGROUND_CONTEXT);
    for (const { record, latestEntryId } of page.candidates) {
      const cached = cache.get(record.id);
      let title: string;
      let updatedAt: number;
      if (cached && cached.latestEntryId === latestEntryId) {
        title = cached.title;
        updatedAt = cached.updatedAt;
      } else {
        const conversation = await runtime.harness.conversation(record.id, BACKGROUND_CONTEXT);
        if (!conversation) continue;
        const [firstPage, lastPage] = await Promise.all([
          conversation.entries({ order: 'ascending' }, TITLE_PAGE_SIZE, undefined, BACKGROUND_CONTEXT),
          conversation.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT)
        ]);
        let derivedTitle = deriveTitle(firstPage.items);
        if (derivedTitle === undefined && firstPage.next) {
          // Rare fallback for histories whose first user message is not near the beginning.
          const broaderPage = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT);
          derivedTitle = deriveTitle(broaderPage.items);
        }
        title = derivedTitle ?? 'New conversation';
        updatedAt = lastPage.items[0]?.model?.[0]?.timestamp ?? 0;
        cache.set(record.id, { latestEntryId, title, updatedAt });
      }
      summaries.push({
        id: record.id,
        title,
        updatedAt,
        parentId: record.parent?.conversationId
      });
    }
    if (!page.next || summaries.length >= 200) break;
    cursor = page.next;
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
}

function deriveTitle(entries: ReadonlyArray<{ model?: readonly ChatMessage[] }>): string | undefined {
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (message?.role !== 'user') continue;
    const text = messageText(message).replace(/\s+/g, ' ').trim();
    if (text) return text.length > 80 ? `${text.slice(0, 77)}…` : text;
  }
  return undefined;
}

export async function forkAgentConversation(
  runtime: AgentRuntime,
  conversationId: ConversationId,
  at?: EntryId
): Promise<Conversation> {
  const conversation = await runtime.harness.conversation(conversationId, BACKGROUND_CONTEXT);
  if (!conversation) throw new Error('Conversation not found');
  let forkAt = at;
  if (forkAt === undefined) {
    const latest = await conversation.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT);
    forkAt = latest.items[0]?.id;
  }
  if (forkAt === undefined) throw new Error('Cannot fork an empty conversation');
  return conversation.fork(forkAt, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
}

function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .map((part: unknown) =>
      part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''
    )
    .join(' ');
}
