import {
  AuthenticationError,
  ConnectionError,
  Honcho,
  HonchoError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  TimeoutError,
  type Peer,
  type Session,
} from "@honcho-ai/sdk";
import type { ReasoningLevel, ResolvedHonchoSettings } from "../config/settings.js";

export type HonchoErrorKind =
  | "auth"
  | "unreachable"
  | "rate-limited"
  | "other";

export function classifyHonchoError(error: unknown): HonchoErrorKind {
  if (
    error instanceof AuthenticationError ||
    error instanceof PermissionDeniedError
  ) {
    return "auth";
  }
  if (error instanceof ConnectionError || error instanceof TimeoutError) {
    return "unreachable";
  }
  if (error instanceof ServerError) {
    return error.status >= 502 && error.status <= 504 ? "unreachable" : "other";
  }
  if (error instanceof RateLimitError) {
    return "rate-limited";
  }
  return "other";
}

export function formatHonchoError(error: unknown): string {
  if (error instanceof HonchoError) {
    const body = error.body as { detail?: unknown } | undefined;
    if (Array.isArray(body?.detail) && body.detail.length > 0) {
      const first = body.detail[0] as { msg?: string; loc?: unknown[] };
      const where = Array.isArray(first.loc)
        ? first.loc.filter((part) => part !== "body").join(".")
        : "";
      if (first.msg) {
        return where ? `${where}: ${first.msg}` : first.msg;
      }
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export interface WorkspaceOutlineResult {
  content: string;
  totals?: {
    peers?: number;
    sessions?: number;
    scopes?: number;
  };
}

export interface SearchMessageHit {
  peerId: string;
  createdAt: string;
  content: string;
}

export interface SearchConclusionHit {
  content: string;
  createdAt: string;
}

export interface SessionContextResult {
  summary: string | null;
  representation: string | null;
  peerCard: string[];
}

export interface OutboxMessageInput {
  role: "user" | "assistant";
  peerId: string;
  content: string;
  createdAtMs: number;
  metadata: Record<string, string>;
  reasoningEnabled: boolean;
}

export interface ReceiptCheckResult {
  status: "pending" | "applied" | "failed" | "erased";
}

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface HonchoService {
  isConfigured(): boolean;
  configure(settings: ResolvedHonchoSettings): void;
  probe(): Promise<ProbeResult>;
  getPeerCard(): Promise<string[]>;
  getWorkspaceOutline(): Promise<WorkspaceOutlineResult | null>;
  getSessionContext(args: {
    sessionId: string;
    scopeId: string | null;
    tokens: number;
    searchQuery?: string;
  }): Promise<SessionContextResult>;
  chatPeer(args: {
    query: string;
    reasoningLevel: ReasoningLevel;
    scopeId?: string | null;
    signal?: AbortSignal;
  }): Promise<string | null>;
  chatWorkspace(args: {
    query: string;
    reasoningLevel: ReasoningLevel;
    signal?: AbortSignal;
  }): Promise<string | null>;
  search(args: {
    query: string;
    scope: "session" | "project" | "workspace";
    sessionId?: string | null;
    scopeId?: string | null;
    limit: number;
    signal?: AbortSignal;
  }): Promise<{
    messages: SearchMessageHit[];
    conclusions: SearchConclusionHit[];
  }>;
  uploadSessionMessages(args: {
    sessionId: string;
    scopeId: string | null;
    aiPeerId: string;
    messages: OutboxMessageInput[];
  }): Promise<{ receiptIds: string[] }>;
  getReceipt(sessionId: string, receiptId: string): Promise<ReceiptCheckResult>;
  waitForReceipt(
    sessionId: string,
    receiptId: string,
    timeoutSeconds?: number,
  ): Promise<ReceiptCheckResult>;
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export class SdkHonchoService implements HonchoService {
  private settings: ResolvedHonchoSettings;
  private fast: Honcho | null = null;
  private dialectic: Honcho | null = null;
  private ensuredScopes = new Set<string>();

  constructor(settings: ResolvedHonchoSettings) {
    this.settings = settings;
    this.rebuildClients();
  }

  isConfigured(): boolean {
    return this.settings.enabled && this.settings.apiKey !== null;
  }

  configure(settings: ResolvedHonchoSettings): void {
    const needsRebuild =
      settings.apiKey !== this.settings.apiKey ||
      settings.baseUrl !== this.settings.baseUrl ||
      settings.workspace !== this.settings.workspace ||
      settings.enabled !== this.settings.enabled;
    this.settings = settings;
    if (needsRebuild) {
      this.ensuredScopes.clear();
      this.rebuildClients();
    }
  }

  private rebuildClients(): void {
    if (!this.settings.enabled || !this.settings.apiKey) {
      this.fast = null;
      this.dialectic = null;
      return;
    }
    const base = {
      apiKey: this.settings.apiKey,
      baseURL: this.settings.baseUrl,
      workspaceId: this.settings.workspace,
    };
    this.fast = new Honcho({
      ...base,
      timeout: 30_000,
      maxRetries: 1,
    });
    this.dialectic = new Honcho({
      ...base,
      timeout: 120_000,
      maxRetries: 0,
    });
  }

  private requireClients(): { fast: Honcho; dialectic: Honcho } {
    if (!this.fast || !this.dialectic) {
      throw new Error(
        "Honcho is not configured. Set apiKey in Honcho plugin settings or HONCHO_API_KEY.",
      );
    }
    return { fast: this.fast, dialectic: this.dialectic };
  }

  private async getUserPeer(client: Honcho): Promise<Peer> {
    return client.peer(this.settings.peerName);
  }

  private async ensureSessionWithScope(
    fast: Honcho,
    sessionId: string,
    scopeId: string | null,
    aiPeerId: string,
  ): Promise<{ session: Session; userPeer: Peer; aiPeer: Peer }> {
    const [userPeer, aiPeer] = await Promise.all([
      fast.peer(this.settings.peerName),
      fast.peer(aiPeerId),
    ]);
    const session = await fast.session(sessionId, {
      peers: [userPeer, [aiPeer, { observeMe: false }]],
    });
    if (scopeId) {
      const membershipKey = `${scopeId}::${sessionId}`;
      if (!this.ensuredScopes.has(membershipKey)) {
        try {
          const scope = await fast.scope(scopeId);
          await scope.addSessions([session]);
          this.ensuredScopes.add(membershipKey);
        } catch {
          // Older Honcho servers or restricted keys may not support scopes; continue without failing writes
        }
      }
    }
    return { session, userPeer, aiPeer };
  }

  async probe(): Promise<ProbeResult> {
    if (!this.fast) {
      return { ok: false, latencyMs: 0, error: "Honcho is not configured" };
    }
    const started = performance.now();
    try {
      const ws = encodeURIComponent(this.settings.workspace);
      await this.fast.http.get(`/v3/workspaces/${ws}/queue/status`);
      return { ok: true, latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      // Workspace/peer-scoped keys may not be allowed to read queue/status
      if (
        error instanceof AuthenticationError &&
        /permissioned|admin/i.test(error.message)
      ) {
        try {
          const ws = encodeURIComponent(this.settings.workspace);
          const peer = encodeURIComponent(this.settings.peerName);
          await this.fast.http.get(`/v3/workspaces/${ws}/peers/${peer}/card`);
          return {
            ok: true,
            latencyMs: Math.round(performance.now() - started),
          };
        } catch (fallbackErr) {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            error: formatHonchoError(fallbackErr),
          };
        }
      }
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: formatHonchoError(error),
      };
    }
  }

  async getPeerCard(): Promise<string[]> {
    const { fast } = this.requireClients();
    const userPeer = await this.getUserPeer(fast);
    const card = await userPeer.getCard();
    return (card ?? []).map((item) => item.trim()).filter(Boolean);
  }

  async getWorkspaceOutline(): Promise<WorkspaceOutlineResult | null> {
    const { fast } = this.requireClients();
    try {
      const ws = encodeURIComponent(this.settings.workspace);
      const res = (await fast.http.get(`/v3/workspaces/${ws}/outline`)) as {
        content?: unknown;
        totals?: { peers?: number; sessions?: number; scopes?: number };
      };
      if (typeof res?.content === "string" && res.content.trim().length > 0) {
        return {
          content: res.content.trim(),
          totals: res.totals,
        };
      }
      return null;
    } catch {
      // Workspace outlines require Honcho >= 3.10 and workspace/admin keys
      return null;
    }
  }

  async getSessionContext(args: {
    sessionId: string;
    scopeId: string | null;
    tokens: number;
    searchQuery?: string;
  }): Promise<SessionContextResult> {
    const { fast } = this.requireClients();
    const userPeer = await this.getUserPeer(fast);

    // If a searchQuery is provided, peer.context() returns semantically filtered representation
    if (args.searchQuery?.trim()) {
      const ctx = await userPeer.context({
        searchQuery: args.searchQuery.trim().slice(0, 2000),
        maxConclusions: 15,
        includeMostFrequent: false,
        ...(args.scopeId ? { scope: args.scopeId } : {}),
      });
      return {
        summary: null,
        representation: ctx.representation?.trim() || null,
        peerCard: (ctx.peerCard ?? []).map((s) => s.trim()).filter(Boolean),
      };
    }

    const session = await fast.session(args.sessionId);
    try {
      const ctx = await session.context({
        tokens: args.tokens,
        summary: true,
        peerTarget: userPeer,
        ...(args.scopeId ? { scope: args.scopeId } : {}),
      });
      return {
        summary: ctx.summary?.content?.trim() || null,
        representation: ctx.peerRepresentation?.trim() || null,
        peerCard: (ctx.peerCard ?? []).map((s) => s.trim()).filter(Boolean),
      };
    } catch {
      // Fallback to summaries() if scope-bound context isn't supported by the key/server
      const summaries = await session.summaries().catch(() => undefined);
      const summary =
        summaries?.longSummary?.content?.trim() ||
        summaries?.shortSummary?.content?.trim() ||
        null;
      return {
        summary,
        representation: null,
        peerCard: [],
      };
    }
  }

  async chatPeer(args: {
    query: string;
    reasoningLevel: ReasoningLevel;
    scopeId?: string | null;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const { dialectic } = this.requireClients();
    const userPeer = await this.getUserPeer(dialectic);
    const answer = await withAbort(
      userPeer.chat(args.query, {
        reasoningLevel: args.reasoningLevel,
        ...(args.scopeId ? { scope: args.scopeId } : {}),
      }),
      args.signal,
    );
    return answer?.trim() || null;
  }

  async chatWorkspace(args: {
    query: string;
    reasoningLevel: ReasoningLevel;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const { dialectic } = this.requireClients();
    const answer = await withAbort(
      dialectic.chat(args.query, {
        reasoningLevel: args.reasoningLevel,
      }),
      args.signal,
    );
    return answer?.trim() || null;
  }

  async search(args: {
    query: string;
    scope: "session" | "project" | "workspace";
    sessionId?: string | null;
    scopeId?: string | null;
    limit: number;
    signal?: AbortSignal;
  }): Promise<{
    messages: SearchMessageHit[];
    conclusions: SearchConclusionHit[];
  }> {
    const { fast } = this.requireClients();
    const userPeer = await this.getUserPeer(fast);

    const searchMessages = async (): Promise<SearchMessageHit[]> => {
      if (args.scope === "session" && args.sessionId) {
        const session = await fast.session(args.sessionId);
        const hits = await session.search(args.query, { limit: args.limit });
        return hits.map((m) => ({
          peerId: m.peerId,
          createdAt: m.createdAt,
          content: m.content,
        }));
      }
      const hits = await fast.search(args.query, { limit: args.limit });
      return hits.map((m) => ({
        peerId: m.peerId,
        createdAt: m.createdAt,
        content: m.content,
      }));
    };

    const searchConclusions = async (): Promise<SearchConclusionHit[]> => {
      const hits = await userPeer.conclusions
        .query(args.query, args.limit)
        .catch(() => []);
      return hits.map((c) => ({
        content: c.content,
        createdAt: c.createdAt,
      }));
    };

    const [messages, conclusions] = await withAbort(
      Promise.all([searchMessages(), searchConclusions()]),
      args.signal,
    );
    return { messages, conclusions };
  }

  async uploadSessionMessages(args: {
    sessionId: string;
    scopeId: string | null;
    aiPeerId: string;
    messages: OutboxMessageInput[];
  }): Promise<{ receiptIds: string[] }> {
    const { fast } = this.requireClients();
    if (args.messages.length === 0) return { receiptIds: [] };

    const { session, userPeer, aiPeer } = await this.ensureSessionWithScope(
      fast,
      args.sessionId,
      args.scopeId,
      args.aiPeerId,
    );

    const inputs = args.messages.map((m) => {
      const peer = m.role === "user" ? userPeer : aiPeer;
      return peer.message(m.content, {
        metadata: m.metadata,
        createdAt: new Date(m.createdAtMs),
        configuration: m.reasoningEnabled
          ? undefined
          : { reasoning: { enabled: false } },
      });
    });

    const created = await session.addMessages(inputs);
    const receiptIds = [
      ...new Set(
        created
          .map((msg) => msg.receiptId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    return { receiptIds };
  }

  async getReceipt(
    sessionId: string,
    receiptId: string,
  ): Promise<ReceiptCheckResult> {
    const { fast } = this.requireClients();
    const session = await fast.session(sessionId);
    const receipt = await session.getReceipt(receiptId);
    return { status: receipt.status };
  }

  async waitForReceipt(
    sessionId: string,
    receiptId: string,
    timeoutSeconds = 30,
  ): Promise<ReceiptCheckResult> {
    const { fast } = this.requireClients();
    const session = await fast.session(sessionId);
    const receipt = await session.waitForReceipt(receiptId, {
      timeout: timeoutSeconds,
    });
    return { status: receipt.status };
  }
}
