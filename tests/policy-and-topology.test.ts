import { describe, expect, it } from "vitest";
import {
  resolveHonchoSettings,
  type RawHonchoSettings,
} from "../src/config/settings.js";
import {
  chunkText,
  collapseSkillBlock,
  extractMessagesFromEvents,
  isTrivialReply,
} from "../src/honcho/capture.js";
import { evaluateThreadExclusion } from "../src/honcho/policy.js";
import { resolveThreadTopology } from "../src/honcho/topology.js";

function makeSettings(overrides: Partial<RawHonchoSettings> = {}) {
  const base: RawHonchoSettings = {
    enabled: true,
    apiKey: "test-key",
    baseUrl: "https://api.honcho.dev",
    workspace: "bb",
    peerName: "evelyn",
    aiPeerMode: "single",
    aiPeerName: "bb",
    sessionMode: "per-thread-scoped",
    defaultRecallScope: "project",
    dialecticReasoning: "medium",
    injectPeerCard: true,
    injectOutline: true,
    injectSessionContext: true,
    contextTokenBudget: 1500,
    saveMessages: true,
    excludeAutomations: true,
    excludeWorkflows: true,
    excludeHiddenThreads: true,
    excludeSideChats: true,
    excludedOriginPlugins: "",
    enableChatTool: true,
    enableSearchTool: true,
    enableContextTool: true,
    ...overrides,
  };
  return resolveHonchoSettings(base, {});
}

describe("evaluateThreadExclusion", () => {
  it("excludes automations and workflows by default", () => {
    const settings = makeSettings();
    expect(
      evaluateThreadExclusion({ originPluginId: "automations" }, settings)
        .excluded,
    ).toBe(true);
    expect(
      evaluateThreadExclusion({ originPluginId: "workflows" }, settings)
        .excluded,
    ).toBe(true);
    expect(
      evaluateThreadExclusion({ originPluginId: "side-chat" }, settings)
        .excluded,
    ).toBe(true);
    expect(
      evaluateThreadExclusion({ visibility: "hidden" }, settings).excluded,
    ).toBe(true);
  });

  it("excludes child threads whose ancestor is an automation or workflow", () => {
    const settings = makeSettings();
    const res = evaluateThreadExclusion(
      {
        originPluginId: null,
        ancestorOriginPluginIds: ["some-other-plugin", "workflows"],
      },
      settings,
    );
    expect(res.excluded).toBe(true);
    expect(res.reason).toContain("inherited from ancestor");
  });

  it("allows automations and workflows when exclusion settings are disabled", () => {
    const settings = makeSettings({
      excludeAutomations: false,
      excludeWorkflows: false,
    });
    expect(
      evaluateThreadExclusion({ originPluginId: "automations" }, settings)
        .excluded,
    ).toBe(false);
    expect(
      evaluateThreadExclusion({ originPluginId: "workflows" }, settings)
        .excluded,
    ).toBe(false);
  });

  it("respects custom excludedOriginPlugins CSV list", () => {
    const settings = makeSettings({
      excludedOriginPlugins: "slack-bot, Custom-Worker",
    });
    expect(
      evaluateThreadExclusion({ originPluginId: "slack-bot" }, settings)
        .excluded,
    ).toBe(true);
    expect(
      evaluateThreadExclusion({ originPluginId: "custom-worker" }, settings)
        .excluded,
    ).toBe(true);
    expect(
      evaluateThreadExclusion({ originPluginId: "github" }, settings).excluded,
    ).toBe(false);
  });
});

describe("resolveThreadTopology", () => {
  it("maps per-thread-scoped sessions with project scope", () => {
    const settings = makeSettings({ sessionMode: "per-thread-scoped" });
    const topo = resolveThreadTopology(
      {
        threadId: "thr_abc123",
        projectId: "proj_99887766",
        projectName: "My Cool App",
        providerId: "claude-code",
      },
      settings,
    );
    expect(topo.sessionId).toBe("bb-thr_abc123");
    expect(topo.scopeId).toBe("proj-my-cool-app-99887766");
    expect(topo.aiPeerId).toBe("bb");
  });

  it("maps per-project sessions and per-provider AI peer when configured", () => {
    const settings = makeSettings({
      sessionMode: "per-project",
      aiPeerMode: "per-provider",
      aiPeerName: "bb",
    });
    const topo = resolveThreadTopology(
      {
        threadId: "thr_abc123",
        projectId: "proj_99887766",
        projectName: "My Cool App",
        providerId: "codex",
      },
      settings,
    );
    expect(topo.sessionId).toBe("evelyn-my-cool-app");
    expect(topo.aiPeerId).toBe("bb-codex");
  });
});

describe("capture extraction and chunking", () => {
  it("extracts user and assistant text, deduplicates user prompts, and skips failed items", () => {
    const { messages, maxSeq } = extractMessagesFromEvents([
      {
        seq: 1,
        type: "client/turn/start",
        createdAt: 1000,
        data: { prompt: "We should use Postgres for the analytics store." },
      },
      {
        seq: 2,
        type: "item/completed",
        createdAt: 1005,
        data: {
          item: {
            type: "userMessage",
            text: "We should use Postgres for the analytics store.",
          },
        },
      },
      {
        seq: 3,
        type: "item/completed",
        createdAt: 1010,
        data: {
          item: {
            type: "toolCall",
            name: "read_file",
          },
        },
      },
      {
        seq: 4,
        type: "item/completed",
        createdAt: 1020,
        data: {
          item: {
            type: "agentMessage",
            status: "completed",
            text: "Noted — I will design the schema around Postgres.",
          },
        },
      },
      {
        seq: 5,
        type: "item/completed",
        createdAt: 1030,
        data: {
          item: {
            type: "agentMessage",
            status: "error",
            text: "partial failure",
          },
        },
      },
      {
        seq: 6,
        type: "client/turn/start",
        createdAt: 1040,
        data: { prompt: "ok" },
      },
    ]);

    expect(maxSeq).toBe(6);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: "user",
      text: "We should use Postgres for the analytics store.",
      reasoningEnabled: true,
    });
    expect(messages[1]).toMatchObject({
      role: "assistant",
      text: "Noted — I will design the schema around Postgres.",
      reasoningEnabled: true,
    });
    expect(messages[2]).toMatchObject({
      role: "user",
      text: "ok",
      reasoningEnabled: false,
    });
  });

  it("collapses skill blocks and chunks long messages", () => {
    expect(
      collapseSkillBlock(
        '<skill name="honcho" location="/x/SKILL.md">\nbody\n</skill>\n\ncheck memory',
      ),
    ).toBe("/skill:honcho check memory");
    expect(isTrivialReply("yes!")).toBe(true);
    expect(isTrivialReply("yes, please use TypeScript")).toBe(false);

    const long = "word ".repeat(300);
    const chunks = chunkText(long, 300);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]).toMatch(/^\[Part 1\/\d+\] /);
  });
});
