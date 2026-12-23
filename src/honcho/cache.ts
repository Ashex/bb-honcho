import type { ResolvedHonchoSettings } from "../config/settings.js";
import type { HonchoStore } from "../storage/db.js";
import type {
  HonchoService,
  SessionContextResult,
  WorkspaceOutlineResult,
} from "./client.js";

const PEER_CARD_KEY = "peer-card";
const OUTLINE_KEY = "workspace-outline";
const SESSION_PREFIX = "session:";

export interface CachedEntry<T> {
  value: T;
  fetchedAtMs: number;
}

export class HonchoMemoryCache {
  private readonly mem = new Map<string, CachedEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly store: HonchoStore,
    private readonly honcho: HonchoService,
  ) {
    this.hydrateFromStore();
  }

  private hydrateFromStore(): void {
    for (const row of this.store.listCache()) {
      try {
        const parsed: unknown = JSON.parse(row.payloadJson);
        this.mem.set(row.cacheKey, {
          value: parsed,
          fetchedAtMs: row.fetchedAtMs,
        });
      } catch {
        // Ignore corrupted cache rows
      }
    }
  }

  private set<T>(key: string, value: T): void {
    const now = Date.now();
    this.mem.set(key, { value, fetchedAtMs: now });
    this.store.setCache(key, value, now);
  }

  private get<T>(key: string): CachedEntry<T> | null {
    const entry = this.mem.get(key);
    return entry ? (entry as CachedEntry<T>) : null;
  }

  getPeerCardSync(): CachedEntry<string[]> | null {
    return this.get<string[]>(PEER_CARD_KEY);
  }

  getOutlineSync(): CachedEntry<WorkspaceOutlineResult> | null {
    return this.get<WorkspaceOutlineResult>(OUTLINE_KEY);
  }

  getSessionContextSync(sessionId: string): CachedEntry<SessionContextResult> | null {
    return this.get<SessionContextResult>(`${SESSION_PREFIX}${sessionId}`);
  }

  clearAll(): void {
    this.mem.clear();
    this.store.clearCache();
  }

  private dedupe(key: string, work: () => Promise<void>): Promise<void> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const run = work().finally(() => {
      if (this.inflight.get(key) === run) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, run);
    return run;
  }

  async refreshGlobal(settings: ResolvedHonchoSettings): Promise<void> {
    if (!this.honcho.isConfigured()) return;
    const tasks: Promise<void>[] = [];

    if (settings.injectPeerCard) {
      tasks.push(
        this.dedupe(PEER_CARD_KEY, async () => {
          const card = await this.honcho.getPeerCard();
          this.set(PEER_CARD_KEY, card);
        }),
      );
    }

    if (settings.injectOutline) {
      tasks.push(
        this.dedupe(OUTLINE_KEY, async () => {
          const outline = await this.honcho.getWorkspaceOutline();
          if (outline) {
            this.set(OUTLINE_KEY, outline);
          }
        }),
      );
    }

    await Promise.allSettled(tasks);
  }

  async refreshSession(
    sessionId: string,
    scopeId: string | null,
    settings: ResolvedHonchoSettings,
  ): Promise<void> {
    if (!this.honcho.isConfigured() || !settings.injectSessionContext) return;
    const key = `${SESSION_PREFIX}${sessionId}`;
    await this.dedupe(key, async () => {
      const ctx = await this.honcho.getSessionContext({
        sessionId,
        scopeId,
        tokens: settings.contextTokenBudget,
      });
      this.set(key, ctx);
    });
  }
}
