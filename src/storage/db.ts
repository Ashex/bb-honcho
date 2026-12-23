import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

export interface ThreadCursorRow {
  threadId: string;
  sessionId: string;
  scopeId: string | null;
  lastIngestedSeq: number;
  updatedAtMs: number;
}

export interface OutboxRow {
  id: number;
  threadId: string;
  sessionId: string;
  scopeId: string | null;
  role: "user" | "assistant";
  peerId: string;
  content: string;
  createdAtMs: number;
  metadataJson: string;
  reasoningEnabled: boolean;
  attempts: number;
  nextRetryAtMs: number;
  lastError: string | null;
}

export interface OutboxInsert {
  threadId: string;
  sessionId: string;
  scopeId: string | null;
  role: "user" | "assistant";
  peerId: string;
  content: string;
  createdAtMs: number;
  metadata: Record<string, string>;
  reasoningEnabled: boolean;
}

export type ReceiptStatus = "pending" | "applied" | "failed" | "erased";

export interface ReceiptRow {
  receiptId: string;
  sessionId: string;
  threadId: string;
  status: ReceiptStatus;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CacheRow {
  cacheKey: string;
  payloadJson: string;
  fetchedAtMs: number;
}

export interface SyncCounts {
  pendingOutbox: number;
  failedOutbox: number;
  pendingReceipts: number;
  appliedReceipts: number;
  trackedThreads: number;
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_cursors (
    thread_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    scope_id TEXT,
    last_ingested_seq INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS upload_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    scope_id TEXT,
    role TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    metadata_json TEXT NOT NULL,
    reasoning_enabled INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_upload_outbox_due
    ON upload_outbox (next_retry_at_ms, session_id, id)`,
  `CREATE TABLE IF NOT EXISTS write_receipts (
    receipt_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_write_receipts_status
    ON write_receipts (status, updated_at_ms)`,
  `CREATE TABLE IF NOT EXISTS memory_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    fetched_at_ms INTEGER NOT NULL
  )`,
];

export class HonchoStore {
  constructor(private readonly db: PluginDatabase) {}

  static open(bb: BbPluginApi): HonchoStore {
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    return new HonchoStore(db);
  }

  getCursor(threadId: string): ThreadCursorRow | null {
    const row = this.db
      .prepare(
        `SELECT thread_id, session_id, scope_id, last_ingested_seq, updated_at_ms
         FROM thread_cursors WHERE thread_id = ?`,
      )
      .get(threadId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      threadId: String(row.thread_id),
      sessionId: String(row.session_id),
      scopeId: typeof row.scope_id === "string" ? row.scope_id : null,
      lastIngestedSeq: Number(row.last_ingested_seq),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  enqueueThreadDelta(args: {
    threadId: string;
    sessionId: string;
    scopeId: string | null;
    nextSeq: number;
    items: OutboxInsert[];
    nowMs?: number;
  }): number {
    const now = args.nowMs ?? Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO thread_cursors (thread_id, session_id, scope_id, last_ingested_seq, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             session_id = excluded.session_id,
             scope_id = excluded.scope_id,
             last_ingested_seq = MAX(thread_cursors.last_ingested_seq, excluded.last_ingested_seq),
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(args.threadId, args.sessionId, args.scopeId, args.nextSeq, now);

      const insert = this.db.prepare(
        `INSERT INTO upload_outbox (
          thread_id, session_id, scope_id, role, peer_id, content,
          created_at_ms, metadata_json, reasoning_enabled, attempts, next_retry_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      );

      for (const item of args.items) {
        insert.run(
          item.threadId,
          item.sessionId,
          item.scopeId,
          item.role,
          item.peerId,
          item.content,
          item.createdAtMs,
          JSON.stringify(item.metadata),
          item.reasoningEnabled ? 1 : 0,
        );
      }
      return args.items.length;
    });

    return tx();
  }

  getDueOutboxBatch(limit = 100, nowMs = Date.now()): OutboxRow[] {
    const first = this.db
      .prepare(
        `SELECT session_id FROM upload_outbox
         WHERE next_retry_at_ms <= ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(nowMs) as { session_id?: string } | undefined;

    if (!first?.session_id) return [];

    const rows = this.db
      .prepare(
        `SELECT id, thread_id, session_id, scope_id, role, peer_id, content,
                created_at_ms, metadata_json, reasoning_enabled, attempts,
                next_retry_at_ms, last_error
         FROM upload_outbox
         WHERE session_id = ? AND next_retry_at_ms <= ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(first.session_id, nowMs, limit) as Record<string, unknown>[];

    return rows.map((r) => ({
      id: Number(r.id),
      threadId: String(r.thread_id),
      sessionId: String(r.session_id),
      scopeId: typeof r.scope_id === "string" ? r.scope_id : null,
      role: r.role === "assistant" ? "assistant" : "user",
      peerId: String(r.peer_id),
      content: String(r.content),
      createdAtMs: Number(r.created_at_ms),
      metadataJson: String(r.metadata_json),
      reasoningEnabled: Number(r.reasoning_enabled) === 1,
      attempts: Number(r.attempts),
      nextRetryAtMs: Number(r.next_retry_at_ms),
      lastError: typeof r.last_error === "string" ? r.last_error : null,
    }));
  }

  markOutboxSent(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    this.db
      .prepare(`DELETE FROM upload_outbox WHERE id IN (${placeholders})`)
      .run(...ids);
  }

  markOutboxFailed(
    ids: number[],
    errorMessage: string,
    retryDelayMs: number,
    nowMs = Date.now(),
  ): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE upload_outbox
         SET attempts = attempts + 1,
             next_retry_at_ms = ?,
             last_error = ?
         WHERE id IN (${placeholders})`,
      )
      .run(nowMs + retryDelayMs, errorMessage.slice(0, 500), ...ids);
  }

  countPendingOutboxForThread(threadId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM upload_outbox WHERE thread_id = ?`)
      .get(threadId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  recordReceipt(
    receiptId: string,
    sessionId: string,
    threadId: string,
    status: ReceiptStatus = "pending",
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO write_receipts (receipt_id, session_id, thread_id, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(receipt_id) DO UPDATE SET
           status = excluded.status,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(receiptId, sessionId, threadId, status, nowMs, nowMs);
  }

  updateReceiptStatus(
    receiptId: string,
    status: ReceiptStatus,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE write_receipts SET status = ?, updated_at_ms = ? WHERE receipt_id = ?`,
      )
      .run(status, nowMs, receiptId);
  }

  listPendingReceipts(limit = 20): ReceiptRow[] {
    const rows = this.db
      .prepare(
        `SELECT receipt_id, session_id, thread_id, status, created_at_ms, updated_at_ms
         FROM write_receipts
         WHERE status = 'pending'
         ORDER BY created_at_ms ASC
         LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];

    return rows.map((r) => ({
      receiptId: String(r.receipt_id),
      sessionId: String(r.session_id),
      threadId: String(r.thread_id),
      status: r.status as ReceiptStatus,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  getLatestReceiptForThread(threadId: string): ReceiptRow | null {
    const r = this.db
      .prepare(
        `SELECT receipt_id, session_id, thread_id, status, created_at_ms, updated_at_ms
         FROM write_receipts
         WHERE thread_id = ?
         ORDER BY created_at_ms DESC
         LIMIT 1`,
      )
      .get(threadId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      receiptId: String(r.receipt_id),
      sessionId: String(r.session_id),
      threadId: String(r.thread_id),
      status: r.status as ReceiptStatus,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  getCache(cacheKey: string): CacheRow | null {
    const r = this.db
      .prepare(
        `SELECT cache_key, payload_json, fetched_at_ms FROM memory_cache WHERE cache_key = ?`,
      )
      .get(cacheKey) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      cacheKey: String(r.cache_key),
      payloadJson: String(r.payload_json),
      fetchedAtMs: Number(r.fetched_at_ms),
    };
  }

  listCache(): CacheRow[] {
    const rows = this.db
      .prepare(`SELECT cache_key, payload_json, fetched_at_ms FROM memory_cache`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      cacheKey: String(r.cache_key),
      payloadJson: String(r.payload_json),
      fetchedAtMs: Number(r.fetched_at_ms),
    }));
  }

  setCache(cacheKey: string, payload: unknown, nowMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO memory_cache (cache_key, payload_json, fetched_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           fetched_at_ms = excluded.fetched_at_ms`,
      )
      .run(cacheKey, JSON.stringify(payload), nowMs);
  }

  clearCache(prefix?: string): void {
    if (prefix) {
      this.db
        .prepare(`DELETE FROM memory_cache WHERE cache_key LIKE ?`)
        .run(`${prefix}%`);
    } else {
      this.db.prepare(`DELETE FROM memory_cache`).run();
    }
  }

  getCounts(): SyncCounts {
    const pendingOutbox = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM upload_outbox`)
          .get() as { cnt: number }
      ).cnt,
    );
    const failedOutbox = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM upload_outbox WHERE attempts > 0`)
          .get() as { cnt: number }
      ).cnt,
    );
    const pendingReceipts = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM write_receipts WHERE status = 'pending'`,
          )
          .get() as { cnt: number }
      ).cnt,
    );
    const appliedReceipts = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM write_receipts WHERE status = 'applied'`,
          )
          .get() as { cnt: number }
      ).cnt,
    );
    const trackedThreads = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM thread_cursors`)
          .get() as { cnt: number }
      ).cnt,
    );
    return {
      pendingOutbox,
      failedOutbox,
      pendingReceipts,
      appliedReceipts,
      trackedThreads,
    };
  }
}
