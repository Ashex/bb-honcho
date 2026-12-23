import {
  sanitizeHonchoId,
  type ResolvedHonchoSettings,
} from "../config/settings.js";

export interface TopologyInput {
  threadId: string;
  projectId?: string | null;
  projectName?: string | null;
  providerId?: string | null;
}

export interface ThreadTopology {
  workspaceId: string;
  userPeerId: string;
  aiPeerId: string;
  scopeId: string | null;
  sessionId: string;
}

export function deriveProjectScopeId(
  projectId: string | null | undefined,
  projectName?: string | null,
): string | null {
  if (!projectId) return null;
  const slug = projectName?.trim()
    ? sanitizeHonchoId(projectName.toLowerCase(), "project").slice(0, 48)
    : null;
  const cleanId = sanitizeHonchoId(projectId, "proj");
  return slug ? `proj-${slug}-${cleanId.slice(-8)}` : `proj-${cleanId}`;
}

export function deriveAiPeerId(
  settings: ResolvedHonchoSettings,
  providerId?: string | null,
): string {
  const base = sanitizeHonchoId(settings.aiPeerName, "bb");
  if (settings.aiPeerMode === "per-provider" && providerId?.trim()) {
    return sanitizeHonchoId(`${base}-${providerId}`, base);
  }
  return base;
}

export function deriveSessionId(
  input: TopologyInput,
  settings: ResolvedHonchoSettings,
): string {
  const peer = sanitizeHonchoId(settings.peerName, "user").toLowerCase();
  if (settings.sessionMode === "per-project") {
    if (input.projectName?.trim()) {
      return sanitizeHonchoId(
        `${peer}-${input.projectName.toLowerCase()}`,
        `${peer}-project`,
      );
    }
    if (input.projectId) {
      return sanitizeHonchoId(`${peer}-${input.projectId}`, `${peer}-project`);
    }
    return `${peer}-bb-personal`;
  }
  return sanitizeHonchoId(`bb-${input.threadId}`, "bb-thread");
}

export function resolveThreadTopology(
  input: TopologyInput,
  settings: ResolvedHonchoSettings,
): ThreadTopology {
  return {
    workspaceId: settings.workspace,
    userPeerId: settings.peerName,
    aiPeerId: deriveAiPeerId(settings, input.providerId),
    scopeId: deriveProjectScopeId(input.projectId, input.projectName),
    sessionId: deriveSessionId(input, settings),
  };
}
