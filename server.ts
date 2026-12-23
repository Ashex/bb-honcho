import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerAgentConfiguration } from "./src/agents/configure.js";
import { registerHonchoTools } from "./src/agents/tools.js";
import { registerHonchoCli } from "./src/cli.js";
import {
  defineHonchoSettings,
  resolveHonchoSettings,
  type ResolvedHonchoSettings,
} from "./src/config/settings.js";
import { HonchoMemoryCache } from "./src/honcho/cache.js";
import { SdkHonchoService, type HonchoService } from "./src/honcho/client.js";
import { HonchoSyncController } from "./src/honcho/sync-service.js";
import { honchoRpcContract, registerHonchoRpc } from "./src/rpc.js";
import { HonchoStore } from "./src/storage/db.js";

export { honchoRpcContract as rpcContract };

export interface HonchoPluginOverrides {
  honchoService?: HonchoService;
  env?: Record<string, string | undefined>;
}

export function createHonchoPlugin(overrides: HonchoPluginOverrides = {}) {
  return async function plugin(bb: BbPluginApi) {
    const settingsHandle = defineHonchoSettings(bb);
    const store = HonchoStore.open(bb);
    const env = overrides.env ?? process.env;

    let settings: ResolvedHonchoSettings = resolveHonchoSettings(
      await settingsHandle.get(),
      env,
    );

    const honcho: HonchoService =
      overrides.honchoService ?? new SdkHonchoService(settings);
    const cache = new HonchoMemoryCache(store, honcho);
    const sync = new HonchoSyncController(
      bb,
      store,
      honcho,
      cache,
      () => settings,
    );

    const reportConfigState = () => {
      if (settings.enabled && !honcho.isConfigured()) {
        bb.status.needsConfiguration(
          "Set apiKey in Honcho settings (`bb plugin config honcho set apiKey <key>`) or set HONCHO_API_KEY.",
        );
      }
    };
    reportConfigState();

    settingsHandle.onChange((nextRaw) => {
      const prev = settings;
      settings = resolveHonchoSettings(nextRaw, env);
      honcho.configure(settings);
      reportConfigState();

      if (
        prev.workspace !== settings.workspace ||
        prev.peerName !== settings.peerName ||
        prev.baseUrl !== settings.baseUrl
      ) {
        cache.clearAll();
      }
      if (honcho.isConfigured()) {
        void cache.refreshGlobal(settings);
        sync.nudge();
      }
      try {
        bb.realtime.publish("sync-updated", {
          threadId: null,
          counts: store.getCounts(),
        });
      } catch {
        // Best-effort
      }
    });

    registerHonchoTools(bb, {
      getSettings: () => settings,
      honcho,
    });

    registerAgentConfiguration(bb, {
      getSettings: () => settings,
      honcho,
      cache,
    });

    registerHonchoCli(bb, {
      settingsHandle,
      getSettings: () => settings,
      honcho,
      store,
      cache,
      sync,
    });

    registerHonchoRpc(bb, {
      getSettings: () => settings,
      honcho,
      store,
      cache,
      sync,
    });

    bb.events.on("thread.created", ({ thread }) => {
      void sync.warmThread(thread);
    });

    bb.events.on("thread.unarchived", ({ thread }) => {
      void sync.warmThread(thread);
    });

    bb.events.on("experimental_thread.settled", (event) => {
      switch (event.outcome) {
        case "completed":
        case "archived":
        case "deleted":
          void sync.captureThreadDelta(event.thread);
          break;
        case "failed":
        case "cancelled":
          break;
      }
    });

    bb.background.service("honcho-sync", {
      async start(signal) {
        if (honcho.isConfigured()) {
          void cache.refreshGlobal(settings);
        }
        await sync.runWorkerLoop(signal);
      },
    });

    bb.background.schedule("honcho-cache-refresh", "*/15 * * * *", async () => {
      if (honcho.isConfigured()) {
        await cache.refreshGlobal(settings);
      }
    });
  };
}

export default createHonchoPlugin();
