import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ResolvedHonchoSettings } from "../config/settings.js";
import type { HonchoStore, OutboxInsert } from "../storage/db.js";
import type { HonchoMemoryCache } from "./cache.js";
import {
  chunkText,
  extractMessagesFromEvents,
  type RawThreadEventRow,
} from "./capture.js";
import {
  classifyHonchoError,
  formatHonchoError,
  type HonchoService,
} from "./client.js";
import { evaluateThreadExclusion } from "./policy.js";
import { resolveThreadTopology } from "./topology.js";

const BATCH_SIZE = 100;
const BASE_RETRY_MS = 10_000;
const MAX_RETRY_MS = 300_000;
const POLL_IDLE_MS = 5_000;

export interface ThreadLike {
  id: string;
  projectId?: string | null;
  providerId?: string | null;
  origin?: string | null;
  originPluginId?: string | null;
  visibility?: string | null;
  parentThreadId?: string | null;
}

export class HonchoSyncController {
  private lastError: string | null = null;
  private wakeResolver: (() => void) | null = null;
  private readonly captureLocks = new Map<string, Promise<number>>();

  constructor(
    private readonly bb: BbPluginApi,
    private readonly store: HonchoStore,
    private readonly honcho: HonchoService,
    private readonly cache: HonchoMemoryCache,
    private readonly getSettings: () => ResolvedHonchoSettings,
  ) {}

  getLastError(): string | null {
    return this.lastError;
  }

  nudge(): void {
    const resolve = this.wakeResolver;
    this.wakeResolver = null;
    resolve?.();
  }

  private waitForWake(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (this.wakeResolver === done) this.wakeResolver = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeResolver = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async resolveAncestorPluginIds(
    thread: ThreadLike,
  ): Promise<string[]> {
    if (!thread.parentThreadId) return [];
    try {
      const ancestorsResult = await this.bb.sdk.threads.experimental_listAncestors(
        { threadIds: [thread.id] },
      );
      const ancestorIds =
        (
          ancestorsResult as unknown as Record<
            string,
            readonly string[] | undefined
          >
        )?.[thread.id] ?? [];
      if (!Array.isArray(ancestorIds) || ancestorIds.length === 0) return [];
      const listed = await this.bb.sdk.threads.list({
        threadIds: [...ancestorIds],
        includeHidden: true,
        limit: Math.min(200, ancestorIds.length),
      });
      const threads = Array.isArray(listed)
        ? listed
        : ((listed as { threads?: ThreadLike[] })?.threads ?? []);
      return threads
        .map((t) => t.originPluginId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    } catch {
      return [];
    }
  }

  private async resolveProjectName(
    projectId: string | null | undefined,
  ): Promise<string | null> {
    if (!projectId) return null;
    try {
      const project = await this.bb.sdk.projects.get({ projectId });
      return project.name ?? null;
    } catch {
      return null;
    }
  }

  async warmThread(thread: ThreadLike): Promise<void> {
    const settings = this.getSettings();
    if (!this.honcho.isConfigured()) return;

    const ancestorOriginPluginIds = await this.resolveAncestorPluginIds(thread);
    const decision = evaluateThreadExclusion(
      {
        originKind: thread.origin ?? null,
        originPluginId: thread.originPluginId ?? null,
        visibility: thread.visibility ?? null,
        ancestorOriginPluginIds,
      },
      settings,
    );
    if (decision.excluded) return;

    const projectName = await this.resolveProjectName(thread.projectId);
    const topology = resolveThreadTopology(
      {
        threadId: thread.id,
        projectId: thread.projectId ?? null,
        projectName,
        providerId: thread.providerId ?? null,
      },
      settings,
    );

    await Promise.allSettled([
      this.cache.refreshGlobal(settings),
      this.cache.refreshSession(topology.sessionId, topology.scopeId, settings),
    ]);
  }

  captureThreadDelta(thread: ThreadLike): Promise<number> {
    const prev = this.captureLocks.get(thread.id) ?? Promise.resolve(0);
    const next = prev
      .catch(() => 0)
      .then(() => this.captureThreadDeltaInner(thread))
      .finally(() => {
        if (this.captureLocks.get(thread.id) === next) {
          this.captureLocks.delete(thread.id);
        }
      });
    this.captureLocks.set(thread.id, next);
    return next;
  }

  private async captureThreadDeltaInner(thread: ThreadLike): Promise<number> {
    const settings = this.getSettings();
    if (!settings.saveMessages || !this.honcho.isConfigured()) return 0;

    const ancestorOriginPluginIds = await this.resolveAncestorPluginIds(thread);
    const decision = evaluateThreadExclusion(
      {
        originKind: thread.origin ?? null,
        originPluginId: thread.originPluginId ?? null,
        visibility: thread.visibility ?? null,
        ancestorOriginPluginIds,
      },
      settings,
    );
    if (decision.excluded) return 0;

    const projectName = await this.resolveProjectName(thread.projectId);
    const topology = resolveThreadTopology(
      {
        threadId: thread.id,
        projectId: thread.projectId ?? null,
        projectName,
        providerId: thread.providerId ?? null,
      },
      settings,
    );

    const cursor = this.store.getCursor(thread.id);
    let afterSeq = cursor?.lastIngestedSeq ?? 0;
    const allEvents: RawThreadEventRow[] = [];

    for (let page = 0; page < 20; page++) {
      let rows: RawThreadEventRow[];
      try {
        rows = (await this.bb.sdk.threads.events.list({
          threadId: thread.id,
          ...(afterSeq > 0 ? { afterSeq } : {}),
          order: "asc",
          limit: 100,
          types: [
            "item/completed",
            "client/thread/start",
            "client/turn/start",
          ],
        })) as unknown as RawThreadEventRow[];
      } catch (error) {
        this.bb.log.warn(
          `Failed reading events for thread ${thread.id}: ${formatHonchoError(error)}`,
        );
        return 0;
      }

      if (!Array.isArray(rows) || rows.length === 0) break;
      allEvents.push(...rows);
      const lastSeq = rows[rows.length - 1]?.seq ?? afterSeq;
      if (lastSeq <= afterSeq || rows.length < 100) break;
      afterSeq = lastSeq;
    }

    if (allEvents.length === 0) return 0;

    const { messages, maxSeq } = extractMessagesFromEvents(allEvents);
    const nextSeq = Math.max(cursor?.lastIngestedSeq ?? 0, maxSeq);
    if (messages.length === 0) {
      if (nextSeq > (cursor?.lastIngestedSeq ?? 0)) {
        this.store.enqueueThreadDelta({
          threadId: thread.id,
          sessionId: topology.sessionId,
          scopeId: topology.scopeId,
          nextSeq,
          items: [],
        });
      }
      return 0;
    }

    const baseMeta: Record<string, string> = {
      source: "bb",
      bb_thread_id: thread.id,
      ...(thread.projectId ? { bb_project_id: thread.projectId } : {}),
      ...(thread.providerId ? { bb_provider: thread.providerId } : {}),
    };

    const items: OutboxInsert[] = messages.flatMap((msg) => {
      const peerId =
        msg.role === "user" ? topology.userPeerId : topology.aiPeerId;
      return chunkText(msg.text).map((chunk) => ({
        threadId: thread.id,
        sessionId: topology.sessionId,
        scopeId: topology.scopeId,
        role: msg.role,
        peerId,
        content: chunk,
        createdAtMs: msg.createdAtMs,
        metadata: baseMeta,
        reasoningEnabled: msg.reasoningEnabled,
      }));
    });

    const count = this.store.enqueueThreadDelta({
      threadId: thread.id,
      sessionId: topology.sessionId,
      scopeId: topology.scopeId,
      nextSeq,
      items,
    });

    this.nudge();
    this.publishSyncUpdate(thread.id);
    return count;
  }

  async flushOnce(): Promise<{
    uploaded: number;
    receiptIds: string[];
    failed: number;
  }> {
    if (!this.honcho.isConfigured()) {
      return { uploaded: 0, receiptIds: [], failed: 0 };
    }

    let uploaded = 0;
    let failed = 0;
    const receiptIds: string[] = [];

    for (let rounds = 0; rounds < 20; rounds++) {
      const batch = this.store.getDueOutboxBatch(BATCH_SIZE);
      if (batch.length === 0) break;

      const sessionId = batch[0]!.sessionId;
      const scopeId = batch[0]!.scopeId;
      const threadId = batch[0]!.threadId;
      const aiPeerId =
        batch.find((row) => row.role === "assistant")?.peerId ??
        this.getSettings().aiPeerName;

      try {
        const result = await this.honcho.uploadSessionMessages({
          sessionId,
          scopeId,
          aiPeerId,
          messages: batch.map((row) => ({
            role: row.role,
            peerId: row.peerId,
            content: row.content,
            createdAtMs: row.createdAtMs,
            metadata: safeParseMetadata(row.metadataJson),
            reasoningEnabled: row.reasoningEnabled,
          })),
        });

        this.store.markOutboxSent(batch.map((r) => r.id));
        uploaded += batch.length;
        this.lastError = null;

        for (const receiptId of result.receiptIds) {
          this.store.recordReceipt(receiptId, sessionId, threadId, "pending");
          receiptIds.push(receiptId);
        }
        this.publishSyncUpdate(threadId);
      } catch (error) {
        const message = formatHonchoError(error);
        const kind = classifyHonchoError(error);
        const maxAttempts = Math.max(...batch.map((r) => r.attempts));
        const backoff = Math.min(
          MAX_RETRY_MS,
          BASE_RETRY_MS * Math.pow(2, Math.min(maxAttempts, 5)),
        );
        this.store.markOutboxFailed(
          batch.map((r) => r.id),
          message,
          kind === "rate-limited" ? Math.max(backoff, 30_000) : backoff,
        );
        this.lastError = message;
        failed += batch.length;
        this.bb.log.warn(
          `Honcho upload failed for session ${sessionId} (${kind}): ${message}`,
        );
        this.publishSyncUpdate(threadId);
        break;
      }
    }

    return { uploaded, receiptIds, failed };
  }

  async pollPendingReceipts(): Promise<number> {
    if (!this.honcho.isConfigured()) return 0;
    const pending = this.store.listPendingReceipts(20);
    if (pending.length === 0) return 0;

    let settled = 0;
    const settings = this.getSettings();

    for (const row of pending) {
      try {
        const check = await this.honcho.getReceipt(
          row.sessionId,
          row.receiptId,
        );
        if (check.status !== "pending") {
          this.store.updateReceiptStatus(row.receiptId, check.status);
          settled += 1;
          if (check.status === "applied") {
            const cursor = this.store.getCursor(row.threadId);
            await Promise.allSettled([
              this.cache.refreshGlobal(settings),
              this.cache.refreshSession(
                row.sessionId,
                cursor?.scopeId ?? null,
                settings,
              ),
            ]);
          }
          this.publishSyncUpdate(row.threadId);
        }
      } catch (error) {
        // Receipts expire after retention window (404); mark erased if older than 24h
        if (Date.now() - row.createdAtMs > 86_400_000) {
          this.store.updateReceiptStatus(row.receiptId, "erased");
        } else {
          this.bb.log.debug(
            `Receipt poll deferred for ${row.receiptId}: ${formatHonchoError(error)}`,
          );
        }
      }
    }

    return settled;
  }

  async runWorkerLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (this.honcho.isConfigured()) {
        await this.flushOnce();
        await this.pollPendingReceipts();
      }
      await this.waitForWake(POLL_IDLE_MS, signal);
    }
  }

  private publishSyncUpdate(threadId: string): void {
    try {
      this.bb.realtime.publish("sync-updated", {
        threadId,
        counts: this.store.getCounts(),
      });
    } catch {
      // Realtime publish is best-effort
    }
  }
}

function safeParseMetadata(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}
