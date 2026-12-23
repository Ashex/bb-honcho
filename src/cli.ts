import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  REASONING_LEVELS,
  type HonchoSettingsHandle,
  type ReasoningLevel,
  type ResolvedHonchoSettings,
} from "./config/settings.js";
import type { HonchoMemoryCache } from "./honcho/cache.js";
import { formatHonchoError, type HonchoService } from "./honcho/client.js";
import type { HonchoSyncController } from "./honcho/sync-service.js";
import { resolveThreadTopology } from "./honcho/topology.js";
import type { HonchoStore } from "./storage/db.js";

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

export function registerHonchoCli(
  bb: BbPluginApi,
  deps: {
    settingsHandle: HonchoSettingsHandle;
    getSettings: () => ResolvedHonchoSettings;
    honcho: HonchoService;
    store: HonchoStore;
    cache: HonchoMemoryCache;
    sync: HonchoSyncController;
  },
): void {
  const requireConfigured = () => {
    const settings = deps.getSettings();
    if (!settings.enabled) {
      throw new PluginCliError("Honcho memory is disabled.", {
        code: "honcho_disabled",
        hint: "Run `bb honcho on` to re-enable Honcho memory.",
      });
    }
    if (!deps.honcho.isConfigured()) {
      throw new PluginCliError("Honcho API key is not configured.", {
        code: "honcho_unconfigured",
        hint: "Run `bb plugin config honcho set apiKey <your-key>` or set HONCHO_API_KEY.",
      });
    }
    return settings;
  };

  bb.cli.register(
    defineCli({
      name: "honcho",
      summary: "Query, inspect, and sync Honcho v3 persistent memory",
      description:
        "Manage persistent cross-session AI memory powered by Honcho v3.",
      commands: {
        status: cliCommand({
          summary: "Show Honcho connection, workspace, and sync queue status",
          options: { json: JSON_OPTION },
          async run(input) {
            const settings = deps.getSettings();
            const counts = deps.store.getCounts();
            const probe = deps.honcho.isConfigured()
              ? await deps.honcho.probe()
              : { ok: false, latencyMs: 0, error: "Not configured" };
            const outline = deps.cache.getOutlineSync()?.value ?? null;
            const peerCard = deps.cache.getPeerCardSync()?.value ?? [];

            const payload = {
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
              probe,
              counts,
              cachedPeerCardFacts: peerCard.length,
              outlineTotals: outline?.totals ?? null,
              lastSyncError: deps.sync.getLastError(),
            };

            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) };
            }

            const lines = [
              `Honcho: ${settings.enabled ? (probe.ok ? `connected (${probe.latencyMs}ms)` : `disconnected (${probe.error ?? "unknown"})`) : "disabled"}`,
              `Endpoint: ${settings.baseUrl}`,
              `Workspace: ${settings.workspace} · Peer: ${settings.peerName} · Session mode: ${settings.sessionMode}`,
              `Exclusions: automations=${settings.excludeAutomations}, workflows=${settings.excludeWorkflows}, hidden=${settings.excludeHiddenThreads}, sideChats=${settings.excludeSideChats}`,
              `Sync: ${counts.pendingOutbox} queued, ${counts.pendingReceipts} deriving, ${counts.appliedReceipts} applied, ${counts.trackedThreads} tracked threads`,
              `Cache: ${peerCard.length} peer card facts`,
            ];
            if (payload.lastSyncError) {
              lines.push(`Last error: ${payload.lastSyncError}`);
            }
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        chat: cliCommand({
          summary: "Ask Honcho a dialectic question",
          positionals: [
            {
              name: "question",
              description: "Natural-language question",
              required: true,
              variadic: true,
            },
          ],
          options: {
            target: {
              type: "enum",
              values: ["user", "workspace"],
              default: "user",
              description: "Ask about the user peer or the whole workspace",
            },
            scope: {
              type: "enum",
              values: ["project", "workspace"],
              description: "Recall boundary for user chat",
            },
            level: {
              type: "enum",
              values: [...REASONING_LEVELS],
              aliases: ["reasoning"],
              description: "Dialectic reasoning budget",
            },
            json: JSON_OPTION,
          },
          async run(input, ctx) {
            const settings = requireConfigured();
            const query = input.positionals.question.join(" ").trim();
            if (!query) {
              throw new PluginCliError("Question must not be empty", {
                code: "empty_question",
              });
            }
            const level: ReasoningLevel =
              (input.options.level as ReasoningLevel | undefined) ??
              settings.dialecticReasoning;
            const scopeChoice = input.options.scope ?? settings.defaultRecallScope;

            let scopeId: string | null = null;
            if (input.options.target === "user" && scopeChoice === "project" && ctx.projectId) {
              let projectName: string | null = null;
              try {
                const project = await bb.sdk.projects.get({ projectId: ctx.projectId });
                projectName = project.name ?? null;
              } catch {
                // ignore
              }
              scopeId = resolveThreadTopology(
                {
                  threadId: ctx.threadId ?? "cli",
                  projectId: ctx.projectId,
                  projectName,
                },
                settings,
              ).scopeId;
            }

            const answer =
              input.options.target === "workspace"
                ? await deps.honcho.chatWorkspace({
                    query,
                    reasoningLevel: level,
                    signal: ctx.signal,
                  })
                : await deps.honcho.chatPeer({
                    query,
                    reasoningLevel: level,
                    scopeId,
                    signal: ctx.signal,
                  });

            const text = answer ?? "(Honcho has nothing on this)";
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ query, target: input.options.target, scopeId, level, answer: text }, null, 2)
                : text,
            };
          },
        }),

        search: cliCommand({
          summary: "Search Honcho messages and conclusions",
          positionals: [
            {
              name: "query",
              description: "Search query",
              required: true,
              variadic: true,
            },
          ],
          options: {
            scope: {
              type: "enum",
              values: ["session", "project", "workspace"],
              default: "workspace",
              description: "Where to search messages",
            },
            limit: {
              type: "integer",
              min: 1,
              max: 50,
              default: 10,
              description: "Max results per group (1-50)",
            },
            json: JSON_OPTION,
          },
          async run(input, ctx) {
            const settings = requireConfigured();
            const query = input.positionals.query.join(" ").trim();
            const topology = resolveThreadTopology(
              {
                threadId: ctx.threadId ?? "cli",
                projectId: ctx.projectId ?? null,
              },
              settings,
            );
            const result = await deps.honcho.search({
              query,
              scope: input.options.scope,
              sessionId: topology.sessionId,
              scopeId: topology.scopeId,
              limit: input.options.limit,
              signal: ctx.signal,
            });
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
            }
            const lines: string[] = [];
            lines.push(`Messages (${result.messages.length}):`);
            for (const m of result.messages) {
              lines.push(`- [${m.createdAt.slice(0, 10)} ${m.peerId}] ${m.content.slice(0, 300)}`);
            }
            lines.push("", `Conclusions (${result.conclusions.length}):`);
            for (const c of result.conclusions) {
              lines.push(`- ${c.content.slice(0, 300)}`);
            }
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        context: cliCommand({
          summary: "Fetch low-latency session/peer context from Honcho",
          options: {
            query: {
              type: "string",
              description: "Optional topic to filter user conclusions",
            },
            scope: {
              type: "enum",
              values: ["project", "workspace"],
              description: "Recall boundary",
            },
            tokens: {
              type: "integer",
              min: 256,
              max: 8192,
              description: "Token budget (256-8192)",
            },
            json: JSON_OPTION,
          },
          async run(input, ctx) {
            const settings = requireConfigured();
            const topology = resolveThreadTopology(
              {
                threadId: ctx.threadId ?? "cli",
                projectId: ctx.projectId ?? null,
              },
              settings,
            );
            const scopeChoice = input.options.scope ?? settings.defaultRecallScope;
            const res = await deps.honcho.getSessionContext({
              sessionId: topology.sessionId,
              scopeId: scopeChoice === "project" ? topology.scopeId : null,
              tokens: input.options.tokens ?? settings.contextTokenBudget,
              searchQuery: input.options.query,
            });
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(res, null, 2) };
            }
            const lines: string[] = [];
            if (res.peerCard.length > 0) {
              lines.push("Peer card:", ...res.peerCard.map((f) => `- ${f}`));
            }
            if (res.summary) lines.push("", "Summary:", res.summary);
            if (res.representation) lines.push("", "Conclusions:", res.representation);
            return {
              exitCode: 0,
              stdout: lines.length > 0 ? lines.join("\n").trim() : "No context available.",
            };
          },
        }),

        outline: cliCommand({
          summary: "Show the Honcho workspace outline",
          options: { json: JSON_OPTION },
          async run(input) {
            requireConfigured();
            const outline = await deps.honcho.getWorkspaceOutline();
            if (!outline) {
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify({ outline: null })
                  : "Workspace outline unavailable (requires Honcho >= 3.10 and a workspace/admin key).",
              };
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(outline, null, 2)
                : outline.content,
            };
          },
        }),

        sync: cliCommand({
          summary: "Flush queued messages to Honcho and refresh cached memory",
          options: {
            wait: {
              type: "boolean",
              description: "Wait for uploaded write receipts to settle",
            },
            json: JSON_OPTION,
          },
          async run(input) {
            const settings = requireConfigured();
            const flushed = await deps.sync.flushOnce();
            let settled = await deps.sync.pollPendingReceipts();

            if (input.options.wait && flushed.receiptIds.length > 0) {
              const pending = deps.store.listPendingReceipts(20);
              for (const row of pending) {
                try {
                  const res = await deps.honcho.waitForReceipt(
                    row.sessionId,
                    row.receiptId,
                    30,
                  );
                  deps.store.updateReceiptStatus(row.receiptId, res.status);
                  if (res.status !== "pending") settled += 1;
                } catch (err) {
                  bb.log.warn(
                    `Waiting on receipt ${row.receiptId} failed: ${formatHonchoError(err)}`,
                  );
                }
              }
            }

            await deps.cache.refreshGlobal(settings);
            const counts = deps.store.getCounts();
            const result = {
              uploaded: flushed.uploaded,
              failed: flushed.failed,
              receiptsSettled: settled,
              counts,
            };
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result, null, 2)
                : `Uploaded ${flushed.uploaded} message(s), failed ${flushed.failed}, settled ${settled} receipt(s). Remaining queue: ${counts.pendingOutbox}.`,
            };
          },
        }),

        on: cliCommand({
          summary: "Enable Honcho memory",
          run: async () => {
            await deps.settingsHandle.experimental_set({ enabled: true });
            return { exitCode: 0, stdout: "Honcho memory enabled." };
          },
        }),

        off: cliCommand({
          summary: "Disable Honcho memory",
          run: async () => {
            await deps.settingsHandle.experimental_set({ enabled: false });
            return { exitCode: 0, stdout: "Honcho memory disabled." };
          },
        }),
      },
    }),
  );
}
