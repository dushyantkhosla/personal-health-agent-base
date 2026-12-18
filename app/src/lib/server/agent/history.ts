import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Context } from '@earendil-works/chord/context';
import type { ConversationRecord, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import { indexedText } from '../../transcript-projection.ts';

/* Tier 2: SQLite FTS5 index over the immutable Tier 1 entries() log.
 * History search orchestrates two seams: an entry-document source (the
 * Harness in production, a recording adapter in tests) and the searchable
 * document store below, backed by SQLite. */

export type HistoryDocument = { text: string; role: string; timestamp: number };

export type HistorySource = {
  latestEntries(
    conversationId: ConversationRecord['id'] | undefined,
    context: Context
  ): Promise<Array<{ id: ConversationRecord['id']; latestEntryId: EntryId | undefined }>>;
  entryPages(
    conversationId: ConversationRecord['id'],
    minEntryId: EntryId | undefined,
    context: Context
  ): AsyncIterable<{ items: ReadonlyArray<EntryRecord>; next?: Cursor }>;
};

export function createHarnessHistorySource(harness: Harness): HistorySource {
  return {
    async latestEntries(conversationId, context) {
      if (conversationId !== undefined) {
        // Scoped searches only inspect the requested conversation; never scan unrelated transcripts.
        return harness.commit(async (tx) => {
          const id = conversationId;
          if (!(await tx.conversation(id))) return [];
          const latestEntryId = await tx.latestEntryId(id);
          return latestEntryId === undefined ? [] : [{ id, latestEntryId }];
        }, context);
      }
      // The Session caches each conversation's newest visible entry ID and updates it on every commit,
      // so unchanged conversations cost no history reads here.
      return harness.commit(async (tx) => {
        const conversations: Array<{ id: ConversationRecord['id']; latestEntryId: EntryId | undefined }> = [];
        let cursor: Cursor | undefined;
        for (;;) {
          const page = await tx.scanConversations({ order: 'ascending' }, 256, cursor);
          for (const record of page.items) {
            conversations.push({ id: record.id, latestEntryId: await tx.latestEntryId(record.id) });
          }
          if (!page.next) break;
          cursor = page.next;
        }
        return conversations;
      }, context);
    },
    async *entryPages(conversationId, minEntryId, context) {
      const conversation = await harness.conversation(conversationId, context);
      if (!conversation) return;
      let cursor: Cursor | undefined;
      for (;;) {
        const page = await conversation.entries(
          { order: 'ascending', ...(minEntryId !== undefined ? { minEntryId } : {}) },
          200,
          cursor,
          context
        );
        yield page;
        if (!page.next) break;
        cursor = page.next;
      }
    }
  };
}

function entryDocument(entry: EntryRecord): HistoryDocument | undefined {
  if (entry.kind === 'pi.system') return undefined; // Prompt snapshots are noise.
  const message = entry.model?.[0];
  if (!message) return undefined;
  let text = indexedText((message as { content?: unknown }).content);
  if (message.role === 'toolResult') text = `[tool result: ${message.toolName}] ${text}`;
  if (!text.trim()) return undefined;
  const ts = (message as { timestamp?: unknown }).timestamp;
  return { text, role: message.role, timestamp: typeof ts === 'number' ? ts : 0 };
}

export type HistorySearchRow = {
  conversation_id: number;
  entry_id: number;
  role: string;
  timestamp: number;
  snippet: string;
};

export type HistoryStore = {
  maxIndexedEntryId(conversationId: ConversationRecord['id']): number | undefined;
  insertPage(
    conversationId: ConversationRecord['id'],
    entries: Array<{ entryId: EntryId; document: HistoryDocument | undefined }>
  ): void;
  search(match: string, filters: { conversationId?: ConversationRecord['id']; sinceMs?: number; limit: number }): HistorySearchRow[];
};

type HistoryStatements = {
  selectMax: ReturnType<DatabaseSync['prepare']>;
  insertMeta: ReturnType<DatabaseSync['prepare']>;
  insertFts: ReturnType<DatabaseSync['prepare']>;
};

let currentStore: { path: string; store: HistoryStore; db: DatabaseSync } | undefined;

export function openHistoryStore(dataDir: string): HistoryStore {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'history.sqlite');
  if (currentStore?.path === path) return currentStore.store;
  currentStore?.db.close();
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
  const statements: HistoryStatements = {
    selectMax: db.prepare('SELECT MAX(entry_id) AS max FROM indexed_entries WHERE conversation_id = ?'),
    insertMeta: db.prepare('INSERT OR IGNORE INTO indexed_entries (conversation_id, entry_id) VALUES (?, ?)'),
    insertFts: db.prepare(
      'INSERT INTO history_fts (content, conversation_id, entry_id, role, timestamp) VALUES (?, ?, ?, ?, ?)'
    )
  };
  const store: HistoryStore = {
    maxIndexedEntryId(conversationId) {
      const row = statements.selectMax.get(conversationId) as { max: number | null } | undefined;
      return row?.max ?? undefined;
    },
    insertPage(conversationId, entries) {
      if (!entries.length) return;
      db.exec('BEGIN');
      try {
        for (const { entryId, document } of entries) {
          const inserted = statements.insertMeta.run(conversationId, entryId);
          if (Number(inserted.changes) === 0) continue;
          if (document) {
            statements.insertFts.run(document.text, conversationId, entryId, document.role, document.timestamp);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    search(match, { conversationId, sinceMs, limit }) {
      let sql = `SELECT conversation_id, entry_id, role, timestamp,
          snippet(history_fts, 0, '[', ']', '…', 12) AS snippet
        FROM history_fts WHERE history_fts MATCH ?`;
      const params: (string | number)[] = [match];
      if (conversationId !== undefined) {
        sql += ' AND CAST(conversation_id AS INTEGER) = ?';
        params.push(conversationId);
      }
      if (sinceMs !== undefined) {
        sql += ' AND CAST(timestamp AS INTEGER) >= ?';
        params.push(sinceMs);
      }
      sql += ' ORDER BY CAST(timestamp AS INTEGER) DESC LIMIT ?';
      params.push(limit);
      return db.prepare(sql).all(...params) as HistorySearchRow[];
    }
  };
  // Keep one store open at a time, as before: switching data directories closes the previous db.
  currentStore = { path, store, db };
  return store;
}

/** Copy new immutable entries into the FTS index (separate SQLite file). */
async function indexNewEntries(
  source: HistorySource,
  store: HistoryStore,
  context: Context,
  conversationId?: ConversationRecord['id']
): Promise<void> {
  for (const { id, latestEntryId } of await source.latestEntries(conversationId, context)) {
    if (latestEntryId === undefined) continue;
    const indexedMax = store.maxIndexedEntryId(id);
    if (indexedMax != null && latestEntryId <= indexedMax) continue;
    const minEntryId = indexedMax != null ? ((indexedMax + 1) as EntryId) : undefined;
    for await (const page of source.entryPages(id, minEntryId, context)) {
      store.insertPage(
        id,
        page.items.map((entry) => ({ entryId: entry.id, document: entryDocument(entry) }))
      );
      // Yield to the event loop between pages so initial indexing cannot stall the server.
      await yieldToEventLoop();
    }
  }
}

function ftsQuery(query: string): string {
  return (query.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(' AND ');
}

export async function searchHistory(
  source: HistorySource,
  dataDir: string,
  args: { query: string; conversationId?: ConversationRecord['id']; since?: string; limit?: number },
  context: Context,
  injectedStore?: HistoryStore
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
  const store = injectedStore ?? openHistoryStore(dataDir);
  await indexNewEntries(source, store, context, args.conversationId);

  const rows = store.search(match, { conversationId: args.conversationId, sinceMs, limit });
  if (!rows.length) return 'No matching history.';
  return rows.map((r) =>
    `- [${new Date(Number(r.timestamp)).toISOString()}] conversation=${r.conversation_id} entry=${r.entry_id} role=${r.role}\n  ${r.snippet}`
  ).join('\n');
}
