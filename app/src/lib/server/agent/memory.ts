import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Context } from '@earendil-works/chord/context';
import {
  defineDoc,
  defineTool,
  type ConversationRecord,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  type ToolRegistration
} from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';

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

/* Tier 2: SQLite FTS5 index over the immutable Tier 1 entries() log. */

type HistoryStatements = {
  selectMax: ReturnType<DatabaseSync['prepare']>;
  insertMeta: ReturnType<DatabaseSync['prepare']>;
  insertFts: ReturnType<DatabaseSync['prepare']>;
};

type HistoryDb = { db: DatabaseSync; statements: HistoryStatements };

let historyDb: HistoryDb | undefined;
let historyDbPath: string | undefined;

function getHistoryDb(dataDir: string): HistoryDb {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'history.sqlite');
  if (historyDb && historyDbPath === path) return historyDb;
  historyDb?.db.close();
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS indexed_entries (
      conversation_id INTEGER NOT NULL, entry_id INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, entry_id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(
      content, conversation_id UNINDEXED, entry_id UNINDEXED,
      role UNINDEXED, timestamp UNINDEXED, tokenize = 'porter unicode61'
    );
  `);
  historyDb = {
    db,
    statements: {
      selectMax: db.prepare('SELECT MAX(entry_id) AS max FROM indexed_entries WHERE conversation_id = ?'),
      insertMeta: db.prepare('INSERT OR IGNORE INTO indexed_entries (conversation_id, entry_id) VALUES (?, ?)'),
      insertFts: db.prepare(
        'INSERT INTO history_fts (content, conversation_id, entry_id, role, timestamp) VALUES (?, ?, ?, ?, ?)'
      )
    }
  };
  historyDbPath = path;
  return historyDb;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (!part || typeof part !== 'object') return '';
    const block = part as Record<string, unknown>;
    if (block.type === 'text' || block.type === 'thinking') return String(block.text ?? block.thinking ?? '');
    if (block.type === 'toolCall') return `[tool ${String(block.name)}] ${JSON.stringify(block.arguments ?? {})}`;
    if (block.type === 'image') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

function entryDocument(entry: EntryRecord): { text: string; role: string; timestamp: number } | undefined {
  if (entry.kind === 'pi.system') return undefined; // Prompt snapshots are noise.
  const message = entry.model?.[0];
  if (!message) return undefined;
  let text = contentText((message as { content?: unknown }).content);
  if (message.role === 'toolResult') text = `[tool result: ${message.toolName}] ${text}`;
  if (!text.trim()) return undefined;
  const ts = (message as { timestamp?: unknown }).timestamp;
  return { text, role: message.role, timestamp: typeof ts === 'number' ? ts : 0 };
}

async function latestConversationEntries(
  harness: Harness,
  context: Context,
  conversationId?: ConversationRecord['id']
): Promise<Array<{ id: ConversationRecord['id']; latest: EntryId | undefined }>> {
  if (conversationId !== undefined) {
    // Scoped searches only inspect the requested conversation; never scan unrelated transcripts.
    return harness.commit(async (tx) => {
      const id = conversationId;
      if (!(await tx.conversation(id))) return [];
      const latest = await tx.latestEntryId(id);
      return latest === undefined ? [] : [{ id, latest }];
    }, context);
  }
  // The Session caches each conversation's newest visible entry ID and updates it on every commit,
  // so unchanged conversations cost no history reads here.
  return harness.commit(async (tx) => {
    const conversations: Array<{ id: ConversationRecord['id']; latest: EntryId | undefined }> = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await tx.scanConversations({ order: 'ascending' }, 256, cursor);
      for (const record of page.items) {
        conversations.push({ id: record.id, latest: await tx.latestEntryId(record.id) });
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return conversations;
  }, context);
}

/** Copy new immutable entries into the FTS index (separate SQLite file). */
async function indexNewEntries(
  harness: Harness,
  db: DatabaseSync,
  statements: HistoryStatements,
  context: Context,
  conversationId?: ConversationRecord['id']
): Promise<void> {
  for (const { id, latest } of await latestConversationEntries(harness, context, conversationId)) {
    if (latest === undefined) continue;
    const row = statements.selectMax.get(id) as { max: number | null } | undefined;
    const indexedMax = row?.max;
    if (indexedMax != null && latest <= indexedMax) continue;
    const minEntryId = indexedMax != null ? ((indexedMax + 1) as EntryId) : undefined;
    const conversation = await harness.conversation(id, context);
    if (!conversation) continue;
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await conversation.entries(
        { order: 'ascending', ...(minEntryId !== undefined ? { minEntryId } : {}) },
        200,
        cursor,
        context
      );
      if (page.items.length) {
        db.exec('BEGIN');
        try {
          for (const entry of page.items) {
            const inserted = statements.insertMeta.run(id, entry.id);
            if (Number(inserted.changes) === 0) continue;
            const doc = entryDocument(entry);
            if (doc) statements.insertFts.run(doc.text, id, entry.id, doc.role, doc.timestamp);
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      // Yield to the event loop between pages so initial indexing cannot stall the server.
      await yieldToEventLoop();
      if (!page.next) break;
      cursor = page.next;
    }
  }
}

function ftsQuery(query: string): string {
  return (query.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(' AND ');
}

export async function searchHistory(
  harness: Harness,
  dataDir: string,
  args: { query: string; conversationId?: ConversationRecord['id']; since?: string; limit?: number },
  context: Context
): Promise<string> {
  const match = ftsQuery(args.query);
  if (!match) return 'No searchable terms in query.';
  let sinceMs: number | undefined;
  if (args.since) {
    const parsed = Date.parse(args.since);
    if (Number.isNaN(parsed)) throw new Error(`Invalid "since" timestamp: ${args.since}`);
    sinceMs = parsed;
  }
  const limit = Math.min(Math.max(Math.trunc(args.limit ?? 10), 1), 50);
  const { db, statements } = getHistoryDb(dataDir);
  await indexNewEntries(harness, db, statements, context, args.conversationId);

  let sql = `SELECT conversation_id, entry_id, role, timestamp,
      snippet(history_fts, 0, '[', ']', '…', 12) AS snippet
    FROM history_fts WHERE history_fts MATCH ?`;
  const params: (string | number)[] = [match];
  if (args.conversationId !== undefined) {
    sql += ' AND CAST(conversation_id AS INTEGER) = ?';
    params.push(args.conversationId);
  }
  if (sinceMs !== undefined) {
    sql += ' AND CAST(timestamp AS INTEGER) >= ?';
    params.push(sinceMs);
  }
  sql += ' ORDER BY CAST(timestamp AS INTEGER) DESC LIMIT ?';
  params.push(limit);

  const rows = db.prepare(sql).all(...params) as Array<{
    conversation_id: number; entry_id: number; role: string; timestamp: number; snippet: string;
  }>;
  if (!rows.length) return 'No matching history.';
  return rows.map((r) =>
    `- [${new Date(Number(r.timestamp)).toISOString()}] conversation=${r.conversation_id} entry=${r.entry_id} role=${r.role}\n  ${r.snippet}`
  ).join('\n');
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
            text: await searchHistory(harness, dataDir, { ...args, conversationId }, context)
          }
        ]
      };
    }
  });

  return { write: [remember, forget], read: [search_history] };
}
