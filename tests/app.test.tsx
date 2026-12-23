// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";

describe("bb-honcho frontend app", () => {
  it("renders settingsSection with live status and exclusion summary", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.settingsSections).toHaveLength(1);

    const slot = renderSlot(
      app.settingsSections[0]!,
      {},
      {
        rpc: {
          getStatus: () => ({
            enabled: true,
            configured: true,
            apiKeySource: "setting",
            baseUrl: "https://api.honcho.dev",
            workspace: "bb",
            peerName: "evelyn",
            aiPeerMode: "single",
            sessionMode: "per-thread-scoped",
            defaultRecallScope: "project",
            exclusions: {
              automations: true,
              workflows: true,
              hiddenThreads: true,
              sideChats: true,
              extraPlugins: [],
            },
            counts: {
              pendingOutbox: 0,
              failedOutbox: 0,
              pendingReceipts: 1,
              appliedReceipts: 4,
              trackedThreads: 2,
            },
            peerCardCount: 3,
            outlineContent: "Workspace: bb",
            lastSyncError: null,
          }),
          probeConnection: () => ({ ok: true, latencyMs: 35, error: null }),
        },
      },
    );

    await slot.findByText(/workspace "bb"/);
    expect(slot.getByText(/automations, workflows/)).toBeTruthy();
    slot.lifecycle.unmount();
  });
});
