import { resolve } from "node:path";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createHonchoPlugin } from "../server.js";
import type {
  HonchoService,
  OutboxMessageInput,
} from "../src/honcho/client.js";

function createMockHonchoService(configured = true) {
  let isCfg = configured;
  const uploaded: Array<{
    sessionId: string;
    scopeId: string | null;
    aiPeerId: string;
    messages: OutboxMessageInput[];
  }> = [];
  let receiptStatus: "pending" | "applied" = "applied";

  const service: HonchoService = {
    isConfigured: () => isCfg,
    configure: (s) => {
      isCfg = s.enabled && s.apiKey !== null;
    },
    probe: vi.fn(async () => ({ ok: true, latencyMs: 42 })),
    getPeerCard: vi.fn(async () => [
      "Prefers TypeScript with strict mode",
      "Uses Vitest for unit tests",
    ]),
    getWorkspaceOutline: vi.fn(async () => ({
      content:
        "Workspace: bb (2 peers, 1 session, 1 scope)\nScopes (recent)\n- proj-demo",
      totals: { peers: 2, sessions: 1, scopes: 1 },
    })),
    getSessionContext: vi.fn(async () => ({
      summary: "Previously discussed Honcho v3 plugin architecture.",
      representation: "- User prefers Scopes per bb project.",
      peerCard: ["Prefers TypeScript with strict mode"],
    })),
    chatPeer: vi.fn(
      async ({ query, scopeId }) =>
        `Answer for "${query}" (${scopeId ?? "workspace"})`,
    ),
    chatWorkspace: vi.fn(
      async ({ query }) => `Workspace answer for "${query}"`,
    ),
    search: vi.fn(async () => ({
      messages: [
        {
          peerId: "evelyn",
          createdAt: "2026-12-23T18:00:00Z",
          content: "Let us build bb-honcho with Honcho v3 scopes.",
        },
      ],
      conclusions: [
        {
          content: "User wants to publish bb-honcho to the marketplace.",
          createdAt: "2026-12-23T18:01:00Z",
        },
      ],
    })),
    uploadSessionMessages: vi.fn(async (args) => {
      uploaded.push(args);
      return { receiptIds: ["rcpt_1"] };
    }),
    getReceipt: vi.fn(async () => ({ status: receiptStatus })),
    waitForReceipt: vi.fn(async () => ({ status: receiptStatus })),
  };

  return {
    service,
    uploaded,
    setReceiptStatus(status: "pending" | "applied") {
      receiptStatus = status;
    },
  };
}

describe("bb-honcho server plugin", () => {
  it("reports needsConfiguration when no API key is configured", async () => {
    const mock = createMockHonchoService(false);
    const { bb, harness } = createFakePluginHost({
      pluginId: "honcho",
      agentSkillIds: ["honcho"],
    });

    await createHonchoPlugin({ honchoService: mock.service, env: {} })(bb);

    expect(harness.inspection.needsConfigurationMessages.length).toBe(1);
    const cfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext(),
    );
    expect(cfg.tools).toEqual([]);
    expect(cfg.skills).toEqual([]);

    await harness.lifecycle.dispose();
  });

  it("injects cached startup memory and excludes automations/workflows by default", async () => {
    const mock = createMockHonchoService(true);
    const { bb, harness } = createFakePluginHost({
      pluginId: "honcho",
      agentSkillIds: ["honcho"],
      settings: { apiKey: "hc_test_123", peerName: "evelyn" },
    });

    await createHonchoPlugin({ honchoService: mock.service, env: {} })(bb);

    // Populate cache via RPC refresh
    await harness.behavior.callRpc("refreshCache", null);

    // Normal user thread receives tools, skill, and <honcho_memory>
    const normalCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_user_1" },
        project: { id: "proj_12345678", name: "Demo" },
        origin: { kind: null, pluginId: null },
      }),
    );
    expect(normalCfg.tools.map((t) => t.name)).toEqual([
      "honcho_chat",
      "honcho_search",
      "honcho_context",
    ]);
    expect(normalCfg.skills).toEqual(["honcho"]);
    expect(normalCfg.instructions).toContain("<honcho_memory");
    expect(normalCfg.instructions).toContain("Prefers TypeScript with strict mode");
    expect(normalCfg.instructions).toContain("Workspace: bb");

    // Automation thread is excluded
    const autoCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_auto_1" },
        origin: { kind: null, pluginId: "automations" },
      }),
    );
    expect(autoCfg.tools).toEqual([]);
    expect(autoCfg.instructions).toBeNull();

    // Workflow thread is excluded
    const wfCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_wf_1" },
        origin: { kind: null, pluginId: "workflows" },
      }),
    );
    expect(wfCfg.tools).toEqual([]);

    // Disabling excludeAutomations allows automation threads
    await harness.behavior.setSettings({ excludeAutomations: false });
    const autoAllowedCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_auto_1" },
        origin: { kind: null, pluginId: "automations" },
      }),
    );
    expect(autoAllowedCfg.tools.map((t) => t.name)).toContain("honcho_chat");

    await harness.lifecycle.dispose();
  });

  it("executes honcho_chat, honcho_search, and honcho_context tools", async () => {
    const mock = createMockHonchoService(true);
    const { bb, harness } = createFakePluginHost({
      pluginId: "honcho",
      agentSkillIds: ["honcho"],
      settings: { apiKey: "hc_test_123", peerName: "evelyn" },
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_12345678",
              providerId: "claude-code",
            }),
        },
        projects: {
          get: async ({ projectId }) => ({
            id: projectId,
            name: "Demo",
          }),
        },
      },
    });

    await createHonchoPlugin({ honchoService: mock.service, env: {} })(bb);

    const chatRes = await harness.behavior.callAgentTool(
      "honcho_chat",
      {
        questions: [
          { question: "What test runner does the user prefer?", reasoning_level: "low" },
        ],
      },
      { threadId: "thr_1", projectId: "proj_12345678" },
    );
    expect(JSON.stringify(chatRes)).toContain("proj-demo-12345678");

    const searchRes = await harness.behavior.callAgentTool(
      "honcho_search",
      { query: "scopes" },
      { threadId: "thr_1", projectId: "proj_12345678" },
    );
    expect(JSON.stringify(searchRes)).toContain("Honcho v3 scopes");

    const ctxRes = await harness.behavior.callAgentTool(
      "honcho_context",
      { query: "architecture" },
      { threadId: "thr_1", projectId: "proj_12345678" },
    );
    expect(JSON.stringify(ctxRes)).toContain("Scopes per bb project");

    await harness.lifecycle.dispose();
  });

  it("captures thread turns to outbox, flushes to Honcho, settles receipts, and skips excluded threads", async () => {
    const mock = createMockHonchoService(true);
    const { bb, harness } = createFakePluginHost({
      pluginId: "honcho",
      agentSkillIds: ["honcho"],
      settings: { apiKey: "hc_test_123", peerName: "evelyn" },
      sdk: {
        projects: {
          get: async ({ projectId }) => ({ id: projectId, name: "Demo" }),
        },
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_12345678",
            }),
          events: {
            list: async () => [
              {
                id: "ev_1",
                scope: "root",
                threadId: "thr_cap_1",
                seq: 1,
                createdAt: 1_700_000_000_000,
                type: "client/turn/start",
                data: { prompt: "Remember I prefer concise commit messages." },
              },
              {
                id: "ev_2",
                scope: "root",
                threadId: "thr_cap_1",
                seq: 2,
                createdAt: 1_700_000_001_000,
                type: "item/completed",
                data: {
                  item: {
                    type: "agentMessage",
                    status: "completed",
                    text: "Got it — concise commit messages.",
                  },
                },
              },
            ],
          },
        },
      },
    });

    await createHonchoPlugin({ honchoService: mock.service, env: {} })(bb);

    // Automation thread should NOT be captured
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_auto_skip",
        projectId: "proj_12345678",
        originPluginId: "automations",
      }),
      lastAssistantText: "Automated report done.",
    });

    // Normal thread SHOULD be captured
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_cap_1",
        projectId: "proj_12345678",
        originPluginId: null,
      }),
      lastAssistantText: "Got it — concise commit messages.",
    });

    // Wait briefly for async event handler to write outbox
    await new Promise((r) => setTimeout(r, 30));

    const flushed = (await harness.behavior.callRpc("flushSync", null)) as {
      uploaded: number;
      settledReceipts: number;
    };
    expect(flushed.uploaded).toBe(2);
    expect(flushed.settledReceipts).toBe(1);
    expect(mock.uploaded).toHaveLength(1);
    expect(mock.uploaded[0]?.sessionId).toBe("bb-thr_cap_1");
    expect(mock.uploaded[0]?.scopeId).toBe("proj-demo-12345678");

    const cliStatus = await harness.behavior.runCli(["status", "--json"]);
    expect(cliStatus.exitCode).toBe(0);
    expect(cliStatus.stdout).toContain('"appliedReceipts": 1');

    const cliOff = await harness.behavior.runCli(["off"]);
    expect(cliOff.exitCode).toBe(0);

    await harness.lifecycle.dispose();
  });

  it("only imports public SDK surfaces", async () => {
    const pkgRoot = resolve(import.meta.dirname, "..");
    const scan = await experimental_scanPublicSdkOnly(pkgRoot, {
      allow: [
        /^@\//,
        /^@honcho-ai\/sdk$/,
        /^@radix-ui\//,
        /^@testing-library\//,
        /^class-variance-authority$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^react$/,
        /^react-dom$/,
        /^vitest(\/|$)/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});
