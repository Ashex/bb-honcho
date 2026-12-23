import type { ResolvedHonchoSettings } from "../config/settings.js";

export interface ThreadPolicySubject {
  originKind?: string | null;
  originPluginId?: string | null;
  visibility?: string | null;
  /** Optional originPluginIds of ancestor threads (parent -> root). */
  ancestorOriginPluginIds?: readonly (string | null | undefined)[];
}

export interface ExclusionDecision {
  excluded: boolean;
  reason: string | null;
}

const AUTOMATIONS_PLUGIN_ID = "automations";
const WORKFLOWS_PLUGIN_ID = "workflows";
const SIDE_CHAT_PLUGIN_ID = "side-chat";

function checkPluginOrigin(
  pluginId: string,
  settings: ResolvedHonchoSettings,
  inherited: boolean,
): ExclusionDecision | null {
  const normalized = pluginId.trim().toLowerCase();
  if (!normalized) return null;

  const prefix = inherited ? "inherited from ancestor " : "";

  if (settings.excludeAutomations && normalized === AUTOMATIONS_PLUGIN_ID) {
    return {
      excluded: true,
      reason: `Excluded by excludeAutomations (${prefix}origin plugin "${normalized}")`,
    };
  }
  if (settings.excludeWorkflows && normalized === WORKFLOWS_PLUGIN_ID) {
    return {
      excluded: true,
      reason: `Excluded by excludeWorkflows (${prefix}origin plugin "${normalized}")`,
    };
  }
  if (settings.excludeSideChats && normalized === SIDE_CHAT_PLUGIN_ID) {
    return {
      excluded: true,
      reason: `Excluded by excludeSideChats (${prefix}origin plugin "${normalized}")`,
    };
  }
  if (settings.excludedOriginPlugins.includes(normalized)) {
    return {
      excluded: true,
      reason: `Excluded by excludedOriginPlugins (${prefix}origin plugin "${normalized}")`,
    };
  }
  return null;
}

/**
 * Evaluates whether a BB thread should be excluded from Honcho memory
 * (both context injection and message capture).
 */
export function evaluateThreadExclusion(
  subject: ThreadPolicySubject,
  settings: ResolvedHonchoSettings,
): ExclusionDecision {
  if (!settings.enabled) {
    return { excluded: true, reason: "Honcho memory is disabled" };
  }

  if (subject.originPluginId) {
    const direct = checkPluginOrigin(subject.originPluginId, settings, false);
    if (direct) return direct;
  }

  if (subject.ancestorOriginPluginIds) {
    for (const ancestorPluginId of subject.ancestorOriginPluginIds) {
      if (!ancestorPluginId) continue;
      const inherited = checkPluginOrigin(ancestorPluginId, settings, true);
      if (inherited) return inherited;
    }
  }

  if (settings.excludeHiddenThreads && subject.visibility === "hidden") {
    return {
      excluded: true,
      reason: "Excluded by excludeHiddenThreads (thread visibility is hidden)",
    };
  }

  return { excluded: false, reason: null };
}
