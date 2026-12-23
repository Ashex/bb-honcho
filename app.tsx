import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";

type StatusData = Awaited<
  ReturnType<ReturnType<typeof useRpc<typeof rpcContract>>["call"]>
> extends never
  ? never
  : {
      enabled: boolean;
      configured: boolean;
      apiKeySource: "setting" | "env" | "none";
      baseUrl: string;
      workspace: string;
      peerName: string;
      aiPeerMode: string;
      sessionMode: string;
      defaultRecallScope: string;
      exclusions: {
        automations: boolean;
        workflows: boolean;
        hiddenThreads: boolean;
        sideChats: boolean;
        extraPlugins: string[];
      };
      counts: {
        pendingOutbox: number;
        failedOutbox: number;
        pendingReceipts: number;
        appliedReceipts: number;
        trackedThreads: number;
      };
      peerCardCount: number;
      outlineContent: string | null;
      lastSyncError: string | null;
    };

type ThreadMemoryData = {
  configured: boolean;
  excluded: boolean;
  exclusionReason: string | null;
  sessionId: string;
  scopeId: string | null;
  pendingOutbox: number;
  receiptStatus: "pending" | "applied" | "failed" | "erased" | null;
  peerCard: string[];
  sessionSummary: string | null;
  representation: string | null;
  outline: string | null;
};

function useHonchoStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<StatusData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(() => {
    rpc.call("getStatus").then(
      (res) => {
        setStatus(res);
        setError(null);
      },
      (err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  useRealtime("sync-updated", refetch);

  return { rpc, status, error, refetch };
}

function useThreadMemory(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<ThreadMemoryData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(() => {
    rpc.call("getThreadMemory", { threadId }).then(
      (res) => {
        setData(res);
        setError(null);
      },
      (err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [rpc, threadId]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  useRealtime("sync-updated", refetch);

  return { data, error, refetch };
}

function syncBadgeText(data: ThreadMemoryData): string {
  if (!data.configured) return "Unconfigured";
  if (data.excluded) return "Excluded";
  if (data.pendingOutbox > 0) return `${data.pendingOutbox} queued`;
  if (data.receiptStatus === "pending") return "Deriving…";
  if (data.receiptStatus === "failed") return "Sync failed";
  if (data.receiptStatus === "applied") return "Synced";
  return "Ready";
}

function HonchoSettingsSection() {
  const { rpc, status, error, refetch } = useHonchoStatus();
  const [probeMsg, setProbeMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<"probe" | "flush" | "refresh" | null>(null);

  const runProbe = async () => {
    setBusy("probe");
    setProbeMsg(null);
    try {
      const res = await rpc.call("probeConnection");
      setProbeMsg(
        res.ok
          ? `Connected (${res.latencyMs}ms)`
          : `Failed: ${res.error ?? "unknown error"}`,
      );
    } catch (err) {
      setProbeMsg(
        `Failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(null);
    }
  };

  const runFlush = async () => {
    setBusy("flush");
    try {
      const res = await rpc.call("flushSync");
      setProbeMsg(
        `Uploaded ${res.uploaded}, failed ${res.failed}, settled ${res.settledReceipts} receipt(s).`,
      );
      refetch();
    } catch (err) {
      setProbeMsg(
        `Sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(null);
    }
  };

  const runRefresh = async () => {
    setBusy("refresh");
    try {
      const res = await rpc.call("refreshCache");
      setProbeMsg(
        `Cached ${res.peerCardCount} peer card fact(s)${res.hasOutline ? " + workspace outline" : ""}.`,
      );
      refetch();
    } catch (err) {
      setProbeMsg(
        `Refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <p className="text-sm text-destructive">
        Could not load Honcho status: {error}
      </p>
    );
  }

  if (!status) {
    return <p className="text-sm text-muted-foreground">Loading status…</p>;
  }

  const activeExclusions = [
    status.exclusions.automations ? "automations" : null,
    status.exclusions.workflows ? "workflows" : null,
    status.exclusions.hiddenThreads ? "hidden threads" : null,
    status.exclusions.sideChats ? "side chats" : null,
    ...status.exclusions.extraPlugins,
  ].filter(Boolean);

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Connection &amp; Sync</CardTitle>
          <CardDescription>
            {status.enabled
              ? status.configured
                ? `Active (${status.baseUrl} · workspace "${status.workspace}" · peer "${status.peerName}")`
                : "API key missing. Add your Honcho API key above or set HONCHO_API_KEY on the server."
              : "Disabled. Enable Honcho memory above to resume injection and sync."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-md border p-2">
              <div className="text-muted-foreground">Queued</div>
              <div className="font-mono text-sm font-medium">
                {status.counts.pendingOutbox}
              </div>
            </div>
            <div className="rounded-md border p-2">
              <div className="text-muted-foreground">Deriving</div>
              <div className="font-mono text-sm font-medium">
                {status.counts.pendingReceipts}
              </div>
            </div>
            <div className="rounded-md border p-2">
              <div className="text-muted-foreground">Applied</div>
              <div className="font-mono text-sm font-medium">
                {status.counts.appliedReceipts}
              </div>
            </div>
            <div className="rounded-md border p-2">
              <div className="text-muted-foreground">Peer Card Facts</div>
              <div className="font-mono text-sm font-medium">
                {status.peerCardCount}
              </div>
            </div>
          </div>

          <div className="text-muted-foreground">
            Exclusions:{" "}
            {activeExclusions.length > 0
              ? activeExclusions.join(", ")
              : "none"}
          </div>

          {status.lastSyncError ? (
            <p className="text-destructive">
              Last sync error: {status.lastSyncError}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null || !status.configured}
              onClick={() => void runProbe()}
            >
              <Icon name="Activity" className="mr-1.5 size-3.5" />
              {busy === "probe" ? "Testing…" : "Test Connection"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null || !status.configured}
              onClick={() => void runFlush()}
            >
              <Icon name="Upload" className="mr-1.5 size-3.5" />
              {busy === "flush" ? "Flushing…" : "Flush Outbox"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null || !status.configured}
              onClick={() => void runRefresh()}
            >
              <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
              {busy === "refresh" ? "Refreshing…" : "Refresh Cache"}
            </Button>
          </div>

          {probeMsg ? (
            <p className="text-muted-foreground">{probeMsg}</p>
          ) : null}

          <p className="text-muted-foreground">
            Tip: Disable provider-native memory or bb&apos;s built-in Memory
            plugin if you want Honcho to be your single memory layer.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function HonchoThreadCardRow({ threadId }: ExperimentalThreadContextCardProps) {
  const { data } = useThreadMemory(threadId);
  const panel = experimental_useAppPanel();
  if (!data) return null;

  return (
    <ThreadContextCardRow
      icon="Brain"
      label="Honcho"
      trailing={syncBadgeText(data)}
      onClick={() => {
        panel.openTab({
          tab: {
            id: "honcho-memory",
            context: { kind: "thread" },
            availability: "action",
          },
          params: { threadId },
        });
      }}
    />
  );
}

function HonchoBannerSummary({
  threadId,
}: ExperimentalThreadContextSegmentProps) {
  const { data } = useThreadMemory(threadId);
  if (!data) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <Icon name="Brain" className="size-3.5" />
      Honcho: {syncBadgeText(data)}
    </span>
  );
}

function HonchoThreadTab({ threadId }: { threadId: string }) {
  const { data, error, refetch } = useThreadMemory(threadId);

  if (error) {
    return (
      <div className="p-4 text-sm text-destructive">
        Failed to load Honcho thread memory: {error}
      </div>
    );
  }
  if (!data) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        Loading Honcho memory…
      </div>
    );
  }

  return (
    <div className="space-y-4 p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-medium">Honcho Memory</h3>
          <p className="font-mono text-xs text-muted-foreground">
            session: {data.sessionId}
            {data.scopeId ? ` · scope: ${data.scopeId}` : ""}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={refetch}>
          <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
          Refresh
        </Button>
      </div>

      {data.excluded ? (
        <Card>
          <CardContent className="pt-4 text-xs text-muted-foreground">
            Memory is excluded for this thread:{" "}
            {data.exclusionReason ?? "Excluded by policy"}.
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">
            Peer Card ({data.peerCard.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="text-xs">
          {data.peerCard.length === 0 ? (
            <p className="text-muted-foreground">
              No peer card facts cached yet.
            </p>
          ) : (
            <ul className="list-disc space-y-1 pl-4">
              {data.peerCard.map((fact, idx) => (
                <li key={idx}>{fact}</li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {data.sessionSummary ? (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">
              Session Summary
            </CardTitle>
          </CardHeader>
          <CardContent className="whitespace-pre-wrap text-xs">
            {data.sessionSummary}
          </CardContent>
        </Card>
      ) : null}

      {data.outline ? (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs uppercase tracking-wide text-muted-foreground">
              Workspace Outline
            </CardTitle>
          </CardHeader>
          <CardContent className="whitespace-pre-wrap font-mono text-xs text-muted-foreground">
            {data.outline}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "honcho-status",
    title: "Status & Sync",
    description:
      "Inspect connection health, queued turns, and Honcho write receipts.",
    component: HonchoSettingsSection,
  });

  app.slots.experimental_threadContextItem({
    id: "honcho-memory-status",
    title: "Honcho Memory",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    order: 60,
    card: { row: HonchoThreadCardRow },
    banner: { summary: HonchoBannerSummary },
  });

  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "honcho-memory",
    title: "Honcho Memory",
    icon: "Brain",
    component: HonchoThreadTab,
    run: ({ threadId, panel }) => {
      panel.openTab({
        tab: {
          id: "honcho-memory",
          context: { kind: "thread" },
          availability: "action",
        },
        params: { threadId },
      });
    },
  });
});
