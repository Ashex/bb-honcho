import { userInfo } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const AI_PEER_MODES = ["single", "per-provider"] as const;
export type AiPeerMode = (typeof AI_PEER_MODES)[number];

export const SESSION_MODES = ["per-thread-scoped", "per-project"] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

export const RECALL_SCOPES = ["project", "workspace"] as const;
export type RecallScope = (typeof RECALL_SCOPES)[number];

export const REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "max",
] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

const DEFAULT_BASE_URL = "https://api.honcho.dev";

function defaultPeerName(): string {
  try {
    const name = userInfo().username?.trim();
    if (name) return sanitizeHonchoId(name);
  } catch {
    // Container or restricted environments may not resolve userInfo
  }
  const envUser = process.env.USER?.trim() || process.env.USERNAME?.trim();
  return envUser ? sanitizeHonchoId(envUser) : "user";
}

export function sanitizeHonchoId(value: string, fallback = "default"): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : DEFAULT_BASE_URL;
}

const urlSchema = z
  .string()
  .trim()
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "Must be a valid http:// or https:// URL");

const honchoIdSchema = z
  .string()
  .trim()
  .min(1, "Must not be empty")
  .max(128, "Must be at most 128 characters")
  .regex(
    /^[A-Za-z0-9_-]+$/,
    "Use only letters, digits, underscores, and hyphens",
  );

export function defineHonchoSettings(bb: BbPluginApi) {
  return bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Enable Honcho memory",
      description:
        "Master switch. When off, nothing is injected into agents or uploaded to Honcho.",
      default: true,
    },
    apiKey: {
      type: "string",
      label: "Honcho API key",
      description:
        "API key from app.honcho.dev (or your self-hosted Honcho server). Falls back to HONCHO_API_KEY on the bb server.",
      secret: true,
    },
    baseUrl: {
      type: "string",
      label: "Honcho server URL",
      description:
        "Honcho v3 API base URL. Use https://api.honcho.dev for Honcho Cloud or e.g. http://localhost:8000 for local Docker.",
      experimental_schema: urlSchema,
      default: DEFAULT_BASE_URL,
    },
    workspace: {
      type: "string",
      label: "Workspace ID",
      description:
        "Honcho workspace ID. Point at a shared workspace to unify memory across bb and other harnesses.",
      experimental_schema: honchoIdSchema,
      default: "bb",
    },
    peerName: {
      type: "string",
      label: "User peer ID",
      description:
        "Your peer identity in Honcho. Reuse the same peer ID across harnesses to share one user profile.",
      experimental_schema: honchoIdSchema,
      default: defaultPeerName(),
    },
    aiPeerMode: {
      type: "select",
      label: "Assistant peer mode",
      description:
        "Attribute agent replies to one shared assistant peer or separate peers per provider (e.g. bb-claude-code, bb-codex).",
      options: [...AI_PEER_MODES],
      experimental_optionLabels: {
        single: "Single assistant peer (default)",
        "per-provider": "Separate peer per provider",
      },
      default: "single",
    },
    aiPeerName: {
      type: "string",
      label: "Assistant peer ID",
      description:
        "Base peer ID for assistant messages (used directly in single mode, or as prefix in per-provider mode).",
      experimental_schema: honchoIdSchema,
      default: "bb",
    },
    sessionMode: {
      type: "select",
      label: "Session mapping",
      description:
        "How bb threads map to Honcho sessions. Per-thread-scoped gives each thread its own session grouped under a per-project Honcho scope.",
      options: [...SESSION_MODES],
      experimental_optionLabels: {
        "per-thread-scoped": "One session per thread, grouped by project scope (default)",
        "per-project": "One shared session per project",
      },
      default: "per-thread-scoped",
    },
    defaultRecallScope: {
      type: "select",
      label: "Default recall scope",
      description:
        "Default boundary for honcho_chat and honcho_context when the agent does not specify a scope.",
      options: [...RECALL_SCOPES],
      experimental_optionLabels: {
        project: "Current project scope (default)",
        workspace: "Whole workspace",
      },
      default: "project",
    },
    dialecticReasoning: {
      type: "select",
      label: "Dialectic reasoning level",
      description: "Default reasoning budget for honcho_chat queries.",
      options: [...REASONING_LEVELS],
      experimental_optionLabels: {
        minimal: "Minimal (fastest)",
        low: "Low",
        medium: "Medium (default)",
        high: "High",
        max: "Max (deepest)",
      },
      default: "medium",
    },
    injectPeerCard: {
      type: "boolean",
      label: "Inject user peer card",
      description:
        "Include your cached Honcho peer card in agent startup instructions.",
      default: true,
    },
    injectOutline: {
      type: "boolean",
      label: "Inject workspace outline",
      description:
        "Include Honcho's zero-cost workspace outline (recent peers, scopes, sessions) in startup instructions.",
      default: true,
    },
    injectSessionContext: {
      type: "boolean",
      label: "Inject session/project context",
      description:
        "Include cached summary and representation for the active thread or project in startup instructions.",
      default: true,
    },
    contextTokenBudget: {
      type: "number",
      label: "Context token budget",
      description:
        "Maximum token budget requested from Honcho session.context() for startup injection (256–8192).",
      experimental_schema: z.number().int().min(256).max(8192),
      default: 1500,
    },
    saveMessages: {
      type: "boolean",
      label: "Save conversation turns",
      description:
        "Automatically capture user and assistant messages into Honcho after each turn settles.",
      default: true,
    },
    excludeAutomations: {
      type: "boolean",
      label: "Exclude automations",
      description:
        "Skip memory injection and message capture for threads spawned by bb automations.",
      default: true,
    },
    excludeWorkflows: {
      type: "boolean",
      label: "Exclude workflows",
      description:
        "Skip memory injection and message capture for threads spawned by bb workflows.",
      default: true,
    },
    excludeHiddenThreads: {
      type: "boolean",
      label: "Exclude hidden worker threads",
      description:
        "Skip memory injection and message capture for hidden background threads.",
      default: true,
    },
    excludeSideChats: {
      type: "boolean",
      label: "Exclude side chats",
      description:
        "Skip memory injection and message capture for ephemeral side-chat threads.",
      default: true,
    },
    excludedOriginPlugins: {
      type: "string",
      label: "Additional excluded origin plugins",
      description:
        "Comma-separated list of extra bb plugin IDs whose spawned threads should be excluded from memory.",
      experimental_schema: z.string().max(1024),
      default: "",
    },
    enableChatTool: {
      type: "boolean",
      label: "Enable honcho_chat tool",
      description: "Expose the dialectic honcho_chat tool to agents.",
      default: true,
    },
    enableSearchTool: {
      type: "boolean",
      label: "Enable honcho_search tool",
      description:
        "Expose the semantic honcho_search tool (messages and conclusions) to agents.",
      default: true,
    },
    enableContextTool: {
      type: "boolean",
      label: "Enable honcho_context tool",
      description:
        "Expose the low-latency honcho_context tool (representation and summaries) to agents.",
      default: true,
    },
  });
}

export type HonchoSettingsHandle = ReturnType<typeof defineHonchoSettings>;
export type RawHonchoSettings = Awaited<
  ReturnType<HonchoSettingsHandle["get"]>
>;

export interface ResolvedHonchoSettings {
  enabled: boolean;
  apiKey: string | null;
  apiKeySource: "setting" | "env" | "none";
  baseUrl: string;
  workspace: string;
  peerName: string;
  aiPeerMode: AiPeerMode;
  aiPeerName: string;
  sessionMode: SessionMode;
  defaultRecallScope: RecallScope;
  dialecticReasoning: ReasoningLevel;
  injectPeerCard: boolean;
  injectOutline: boolean;
  injectSessionContext: boolean;
  contextTokenBudget: number;
  saveMessages: boolean;
  excludeAutomations: boolean;
  excludeWorkflows: boolean;
  excludeHiddenThreads: boolean;
  excludeSideChats: boolean;
  excludedOriginPlugins: string[];
  enableChatTool: boolean;
  enableSearchTool: boolean;
  enableContextTool: boolean;
}

export function parseCsvPluginIds(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part.length > 0),
    ),
  ];
}

export function resolveHonchoSettings(
  raw: RawHonchoSettings,
  env: Record<string, string | undefined> = process.env,
): ResolvedHonchoSettings {
  const settingKey = raw.apiKey?.trim() || "";
  const envKey = env.HONCHO_API_KEY?.trim() || "";
  const apiKey = settingKey || envKey || null;
  const apiKeySource: ResolvedHonchoSettings["apiKeySource"] = settingKey
    ? "setting"
    : envKey
      ? "env"
      : "none";

  return {
    enabled: raw.enabled,
    apiKey,
    apiKeySource,
    baseUrl: normalizeBaseUrl(raw.baseUrl || env.HONCHO_BASE_URL || DEFAULT_BASE_URL),
    workspace: sanitizeHonchoId(raw.workspace || env.HONCHO_WORKSPACE || "bb", "bb"),
    peerName: sanitizeHonchoId(raw.peerName || env.HONCHO_PEER_NAME || defaultPeerName(), "user"),
    aiPeerMode: AI_PEER_MODES.includes(raw.aiPeerMode as AiPeerMode)
      ? (raw.aiPeerMode as AiPeerMode)
      : "single",
    aiPeerName: sanitizeHonchoId(raw.aiPeerName || "bb", "bb"),
    sessionMode: SESSION_MODES.includes(raw.sessionMode as SessionMode)
      ? (raw.sessionMode as SessionMode)
      : "per-thread-scoped",
    defaultRecallScope: RECALL_SCOPES.includes(raw.defaultRecallScope as RecallScope)
      ? (raw.defaultRecallScope as RecallScope)
      : "project",
    dialecticReasoning: REASONING_LEVELS.includes(raw.dialecticReasoning as ReasoningLevel)
      ? (raw.dialecticReasoning as ReasoningLevel)
      : "medium",
    injectPeerCard: raw.injectPeerCard,
    injectOutline: raw.injectOutline,
    injectSessionContext: raw.injectSessionContext,
    contextTokenBudget: Number.isInteger(raw.contextTokenBudget)
      ? Math.min(8192, Math.max(256, raw.contextTokenBudget))
      : 1500,
    saveMessages: raw.saveMessages,
    excludeAutomations: raw.excludeAutomations,
    excludeWorkflows: raw.excludeWorkflows,
    excludeHiddenThreads: raw.excludeHiddenThreads,
    excludeSideChats: raw.excludeSideChats,
    excludedOriginPlugins: parseCsvPluginIds(raw.excludedOriginPlugins),
    enableChatTool: raw.enableChatTool,
    enableSearchTool: raw.enableSearchTool,
    enableContextTool: raw.enableContextTool,
  };
}
