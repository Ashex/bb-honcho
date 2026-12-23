import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ResolvedHonchoSettings } from "./config/settings.js";
import type { HonchoMemoryCache } from "./honcho/cache.js";
import type { HonchoService } from "./honcho/client.js";
import { evaluateThreadExclusion } from "./honcho/policy.js";
import type { HonchoSyncController } from "./honcho/sync-service.js";
import { resolveThreadTopology } from "./honcho/topology.js";
import type { HonchoStore } from "./storage/db.js";

const syncCountsSchema = z
  .object({
    pendingOutbox: z.number().int(),
    failedOutbox: z.number().int(),
    pendingReceipts: z.number().int(),
    appliedReceipts: z.number().int(),
    trackedThreads: z.number().int(),
  })
  .strict();

export const honchoRpcContract = defineRpcContract({
  getStatus: {
    input: z.null(),
    output: z
      .object({
        enabled: z.boolean(),
        configured: z.boolean(),
        apiKeySource: z.enum(["setting", "env", "none"]),
        baseUrl: z.string(),
        workspace: z.string(),
        peerName: z.string(),
        aiPeerMode: z.string(),
        sessionMode: z.string(),
        defaultRecallScope: z.string(),
        exclusions: z
          .object({
            automations: z.boolean(),
            workflows: z.boolean(),
            hiddenThreads: z.boolean(),
            sideChats: z.boolean(),
            extraPlugins: z.array(z.string()),
          })
          .strict(),
        counts: syncCountsSchema,
        peerCardCount: z.number().int(),
        outlineContent: z.string().nullable(),
        lastSyncError: z.string().nullable(),
      })
      .strict(),
  },
  probeConnection: {
    input: z.null(),
    output: z
      .object({
        ok: z.boolean(),
        latencyMs: z.number(),
        error: z.string().nullable(),
      })
      .strict(),
  },
  flushSync: {
    input: z.null(),
    output: z
      .object({
        uploaded: z.number().int(),
        failed: z.number().int(),
        settledReceipts: z.number().int(),
        counts: syncCountsSchema,
      })
      .strict(),
  },
  refreshCache: {
    input: z.null(),
    output: z
      .object({
        peerCardCount: z.number().int(),
        hasOutline: z.boolean(),
      })
      .strict(),
  },
  getThreadMemory: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z
      .object({
        configured: z.boolean(),
        excluded: z.boolean(),
        exclusionReason: z.string().nullable(),
        sessionId: z.string(),
        scopeId: z.string().nullable(),
        pendingOutbox: z.number().int(),
        receiptStatus: z
          .enum(["pending", "applied", "failed", "erased"])
          .nullable(),
        peerCard: z.array(z.string()),
        sessionSummary: z.string().nullable(),
        representation: z.string().nullable(),
        outline: z.string().nullable(),
      })
      .strict(),
  },
});

export function registerHonchoRpc(
  bb: BbPluginApi,
  deps: {
    getSettings: () => ResolvedHonchoSettings;
    honcho: HonchoService;
    store: HonchoStore;
    cache: HonchoMemoryCache;
    sync: HonchoSyncController;
  },
): void {
  bb.rpc.register(honchoRpcContract, {
    getStatus() {
      const settings = deps.getSettings();
      return {
        enabled: settings.enabled,
        configured: deps.honcho.isConfigured(),
        apiKeySource: settings.apiKeySource,
        baseUrl: settings.baseUrl,
        workspace: settings.workspace,
        peerName: settings.peerName,
        aiPeerMode: settings.aiPeerMode,
        sessionMode: settings.sessionMode,
        defaultRecallScope: settings.defaultRecallScope,
        exclusions: {
          automations: settings.excludeAutomations,
          workflows: settings.excludeWorkflows,
          hiddenThreads: settings.excludeHiddenThreads,
          sideChats: settings.excludeSideChats,
          extraPlugins: settings.excludedOriginPlugins,
        },
        counts: deps.store.getCounts(),
        peerCardCount: deps.cache.getPeerCardSync()?.value.length ?? 0,
        outlineContent: deps.cache.getOutlineSync()?.value.content ?? null,
        lastSyncError: deps.sync.getLastError(),
      };
    },

    async probeConnection() {
      const res = await deps.honcho.probe();
      return {
        ok: res.ok,
        latencyMs: res.latencyMs,
        error: res.error ?? null,
      };
    },

    async flushSync() {
      const flushed = await deps.sync.flushOnce();
      const settledReceipts = await deps.sync.pollPendingReceipts();
      return {
        uploaded: flushed.uploaded,
        failed: flushed.failed,
        settledReceipts,
        counts: deps.store.getCounts(),
      };
    },

    async refreshCache() {
      await deps.cache.refreshGlobal(deps.getSettings());
      return {
        peerCardCount: deps.cache.getPeerCardSync()?.value.length ?? 0,
        hasOutline: deps.cache.getOutlineSync() !== null,
      };
    },

    async getThreadMemory({ threadId }) {
      const settings = deps.getSettings();
      let projectId: string | null = null;
      let projectName: string | null = null;
      let providerId: string | null = null;
      let originKind: string | null = null;
      let originPluginId: string | null = null;
      let visibility: string | null = null;

      try {
        const thread = await bb.sdk.threads.get({ threadId });
        projectId = thread.projectId ?? null;
        providerId = thread.providerId ?? null;
        originPluginId = thread.originPluginId ?? null;
        visibility =
          (thread as { visibility?: string | null }).visibility ?? null;
      } catch {
        // Thread may not exist or be inaccessible
      }

      if (projectId) {
        try {
          const project = await bb.sdk.projects.get({ projectId });
          projectName = project.name ?? null;
        } catch {
          // Ignore
        }
      }

      const exclusion = evaluateThreadExclusion(
        { originKind, originPluginId, visibility },
        settings,
      );
      const topology = resolveThreadTopology(
        { threadId, projectId, projectName, providerId },
        settings,
      );
      const sessionCtx = deps.cache.getSessionContextSync(topology.sessionId);
      const latestReceipt = deps.store.getLatestReceiptForThread(threadId);

      return {
        configured: deps.honcho.isConfigured(),
        excluded: exclusion.excluded,
        exclusionReason: exclusion.reason,
        sessionId: topology.sessionId,
        scopeId: topology.scopeId,
        pendingOutbox: deps.store.countPendingOutboxForThread(threadId),
        receiptStatus: latestReceipt?.status ?? null,
        peerCard: deps.cache.getPeerCardSync()?.value ?? [],
        sessionSummary: sessionCtx?.value.summary ?? null,
        representation: sessionCtx?.value.representation ?? null,
        outline: deps.cache.getOutlineSync()?.value.content ?? null,
      };
    },
  });
}
