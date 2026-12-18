import { randomUUID } from 'node:crypto';
import {
  defineDoc,
  defineTool,
  type ConversationRecord,
  type Harness,
  type ToolRegistration
} from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { createHarnessHistorySource, searchHistory } from './history.ts';

/* Tier 3: hot current-state Document (standing preferences / current state). */

export type MemoryItem = { id: string; text: string; updatedAt: number };
export type MemoryState = { items: MemoryItem[] };

/** Lean session-scoped Pi Durable Document; raw history remains the source of truth. */
export const MemoryDoc = defineDoc<MemoryState>({
  kind: 'agent.memory',
  version: 1,
  scope: 'session',
  initial: () => ({ items: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50
});

export function renderMemory(state: Readonly<MemoryState> | undefined): string | undefined {
  if (!state?.items.length) return undefined;
  return state.items.map((item) => `- [${item.id}] ${item.text}`).join('\n');
}

/**
 * Tools split by capability: remember/forget write profile memory and belong to
 * the orchestrator-only extension; search_history is read-only and stays in core.
 */
export function createMemoryTools(
  getHarness: () => Harness | undefined,
  dataDir: string
): { write: ToolRegistration[]; read: ToolRegistration[] } {
  const remember = defineTool({
    name: 'remember',
    description:
      'Add or update a durable fact in the user profile memory injected every turn (standing preferences, goals, constraints, routines, communication style, relevant context). Use proactively whenever a user message reveals durable profile information; the user should never need to ask you to remember it. If id matches an existing item, replaces that item\'s text in place. Do not store transient symptoms/requests, tool outputs, speculation, secrets, or full chat logs.',
    parameters: obj({
      text: str({ description: 'One concise durable profile fact.' }),
      id: opt(str({ description: 'Optional stable id, e.g. profile-sleep-goal. Reuse the existing id to update a fact.' }))
    }),
    // Default unsafe replay: side effect must not repeat blindly after a crash.
    execute: async (args, api, context) => {
      const text = args.text.trim();
      if (!text) throw new Error('Nothing to remember: text is empty.');
      const requestedId = args.id?.trim() || undefined;
      const now = api.now();
      const id = await api.commit(async (tx) => {
        const memory = await tx.doc(MemoryDoc);
        const existingByText = memory.items.find((item) => item.text.toLowerCase() === text.toLowerCase());
        if (existingByText) {
          existingByText.updatedAt = now;
          if (requestedId && !memory.items.some((item) => item !== existingByText && item.id === requestedId)) {
            existingByText.id = requestedId;
          }
          return existingByText.id;
        }
        if (requestedId) {
          const existingById = memory.items.find((item) => item.id === requestedId);
          if (existingById) {
            existingById.text = text;
            existingById.updatedAt = now;
            return existingById.id;
          }
        }
        const nextId = requestedId || `mem-${randomUUID().slice(0, 8)}`;
        memory.items.push({ id: nextId, text, updatedAt: now });
        if (memory.items.length > 50) memory.items.splice(0, memory.items.length - 50);
        return nextId;
      }, context);
      return { output: [{ type: 'text', text: `Remembered [${id}]: ${text}` }] };
    }
  });

  const forget = defineTool({
    name: 'forget',
    description: 'Remove a durable profile fact from user profile memory by id.',
    parameters: obj({ id: str({ description: 'The id shown in current_state.' }) }),
    // Default unsafe replay: side effect.
    execute: async (args, api, context) => {
      const removed = await api.commit(async (tx) => {
        const memory = await tx.doc(MemoryDoc);
        const index = memory.items.findIndex((item) => item.id === args.id.trim());
        return index === -1 ? undefined : memory.items.splice(index, 1)[0];
      }, context);
      return {
        output: [{ type: 'text', text: removed ? `Forgot [${removed.id}]: ${removed.text}` : `No memory item "${args.id}".` }]
      };
    }
  });

  const search_history = defineTool({
    name: 'search_history',
    description:
      'Search the full immutable history (all conversations, across weeks) with SQLite FTS5. Returns snippets with timestamps, conversation IDs, and entry pointers so you can judge recency and supersession.',
    parameters: obj({
      query: str({ description: 'Keywords to search.' }),
      conversationId: opt(num({ description: 'Limit to one conversation ID.' })),
      since: opt(str({ description: 'Only entries at/after this ISO date/time.' })),
      limit: opt(num({ description: 'Max results (default 10, max 50).' }))
    }),
    // Pure read with a disposable cache: safe to rerun after a crash.
    replay: 'safe',
    execute: async (args, _api, context) => {
      const harness = getHarness();
      if (!harness) throw new Error('Agent harness is not ready yet.');
      const conversationId = args.conversationId as ConversationRecord['id'] | undefined;
      return {
        output: [
          {
            type: 'text',
            text: await searchHistory(createHarnessHistorySource(harness), dataDir, { ...args, conversationId }, context)
          }
        ]
      };
    }
  });

  return { write: [remember, forget], read: [search_history] };
}
