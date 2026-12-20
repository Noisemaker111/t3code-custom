import { useCallback, useEffect, useState } from "react";
import { BrainCircuitIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import {
  HubBadge,
  HubButton,
  HubKpiCard,
  HubPage,
  HubPanel,
  HubSegmented,
  type HubTone,
} from "./ui";
import {
  fmtBytes,
  fmtCompact,
  fmtDetroit,
  getHubApiBase,
  hubGet,
  hubPeek,
} from "./hubApi";

type EttinTab = "live" | "dashboard";

interface EttinLaneInfo {
  availablePermits?: number;
  capacity?: number;
  mode?: string;
  routes?: string[];
}

interface EttinStatusResponse {
  fetchedAt: string;
  health: {
    ok: boolean;
    url: string;
    error?: string;
    model?: string;
    modelVersion?: string;
    modelStage?: string;
    precision?: string;
    schemaVersion?: string;
    taskSizerVersion?: string;
    uptimeSec?: number;
    catalogVectors?: number;
    memoryDescriptions?: number;
    telemetryDropped?: number;
    telemetryPending?: number;
    cacheSize?: number;
    intraThreads?: number;
    rssMb?: number;
    heads: {
      routeLoaded: boolean;
      taskSizerLoaded: boolean;
      rerankerLoaded: boolean;
      sideLaneLoaded: boolean;
      unifiedProfilerLoaded: boolean;
    };
    lanes: Record<string, EttinLaneInfo>;
  };
  dashboard: {
    available: boolean;
    path: string;
    sizeBytes: number;
    updatedAt: string | null;
  };
  routing: {
    available: boolean;
    taggedTotal: number;
    tagged24h: number;
    driftCounts: Array<{ kind: string; count: number }>;
    complexityCounts: Array<{ level: string; count: number }>;
    recentRoutes: Array<{
      decision_id: string;
      ts: string;
      project: string | null;
      model_version: string | null;
      task_complexity: string | null;
      chosen_provider: string | null;
      chosen_model: string | null;
      chosen_effort: string | null;
      outcome: string | null;
      prompt_preview: string | null;
    }>;
  };
}

function fmtUptime(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec)) return "—";
  if (sec >= 86400) return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m ${Math.floor(sec % 60)}s`;
  return `${Math.round(sec)}s`;
}

const HEAD_LABELS: Array<{
  key: keyof EttinStatusResponse["health"]["heads"];
  label: string;
  desc: string;
}> = [
  { key: "routeLoaded", label: "Route head", desc: "Model, provider & effort routing" },
  { key: "taskSizerLoaded", label: "Task sizer", desc: "Complexity & budget sizing" },
  { key: "rerankerLoaded", label: "Reranker", desc: "Context & memory retrieval ranking" },
  { key: "sideLaneLoaded", label: "Side lane", desc: "Quick-ask vs main-turn gating" },
  { key: "unifiedProfilerLoaded", label: "Profiler", desc: "Unified prompt & drift profiling" },
];

export function EttinPage() {
  const [tab, setTab] = useState<EttinTab>("live");
  const [status, setStatus] = useState<EttinStatusResponse | null>(() =>
    hubPeek<EttinStatusResponse>("/api/ettin/status"),
  );
  const [loading, setLoading] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const res = await hubGet<EttinStatusResponse>(
        `/api/ettin/status${force ? "?refresh=1" : ""}`,
        { force },
      );
      setStatus(res);
    } catch {
      // keep previous snapshot
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    const id = window.setInterval(() => void load(false), 15_000);
    return () => window.clearInterval(id);
  }, [load]);

  const health = status?.health;
  const routing = status?.routing;
  const dashboard = status?.dashboard;
  const loadedCount = health
    ? Object.values(health.heads).filter(Boolean).length
    : 0;
  const dashboardUrl = `${getHubApiBase()}/api/ettin/dashboard`;

  return (
    <HubPage
      title="Ettin"
      subtitle={
        health?.ok
          ? `${health.modelVersion ?? health.model ?? "ettin"} · ${health.modelStage ?? "live"} · up ${fmtUptime(health.uptimeSec)}`
          : "Local routing brain & learning history"
      }
      headerCenter={
        <HubSegmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "live", label: "Live Brain" },
            { value: "dashboard", label: "Learning Dashboard" },
          ]}
        />
      }
      headerRight={
        <>
          {tab === "dashboard" && dashboard?.available ? (
            <>
              <HubButton
                onClick={() => setIframeKey((k) => k + 1)}
                title="Reload snapshot"
              >
                <RefreshCwIcon className="mr-1.5 inline size-3.5" />
                Reload
              </HubButton>
              <a
                href={dashboardUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
              >
                <ExternalLinkIcon className="size-3.5" />
                Open
              </a>
            </>
          ) : null}
          <HubButton onClick={() => void load(true)} disabled={loading}>
            {loading ? "Refreshing..." : "Refresh"}
          </HubButton>
        </>
      }
    >
      {/* Mobile switcher */}
      <div className="lg:hidden">
        <HubSegmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "live", label: "Live Brain" },
            { value: "dashboard", label: "Learning Dashboard" },
          ]}
        />
      </div>

      {tab === "live" ? (
        <div className="flex flex-col gap-3.5">
          {/* 4 KPI cards */}
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <HubKpiCard
              label="Server status"
              value={health?.ok ? "Online" : "Offline"}
              sub={
                health?.ok
                  ? `${health.precision ?? "fp16"} · schema ${health.schemaVersion ?? "v2"} · ${health.intraThreads ?? "?"} threads`
                  : health?.error || "Local daemon not responding"
              }
              tone={health?.ok ? "default" : "err"}
            />
            <HubKpiCard
              label="Model heads"
              value={`${loadedCount} / 5`}
              sub={
                health?.taskSizerVersion
                  ? `Sizer: ${health.taskSizerVersion}`
                  : "Loaded inference heads"
              }
              tone={loadedCount === 5 ? "default" : loadedCount > 0 ? "warn" : "err"}
            />
            <HubKpiCard
              label="Decisions tagged (24h)"
              value={routing?.available ? fmtCompact(routing.tagged24h) : "—"}
              sub={
                routing?.available
                  ? `${fmtCompact(routing.taggedTotal)} total · ${routing.recentRoutes.length} recent routes`
                  : "telemetry.sqlite unavailable"
              }
            />
            <HubKpiCard
              label="Telemetry health"
              value={
                health?.ok
                  ? `${health.telemetryDropped ?? 0}`
                  : "—"
              }
              {...(health?.ok ? { unit: "dropped" } : {})}
              sub={
                health?.ok
                  ? `${health.telemetryPending ?? 0} pending · ${health.catalogVectors ?? 0} catalog · ${health.memoryDescriptions ?? 0} mem`
                  : "Waiting for server"
              }
              tone={(health?.telemetryDropped ?? 0) > 0 ? "warn" : "default"}
            />
          </section>

          {/* Model heads + Lane permits */}
          <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
            <HubPanel
              title="Loaded model heads"
              subtitle={health?.model ? `Active model: ${health.model}` : "Live inference capabilities"}
              right={
                dashboard?.available ? (
                  <HubButton onClick={() => setTab("dashboard")}>
                    <BrainCircuitIcon className="mr-1.5 inline size-3.5" />
                    View Learning History
                  </HubButton>
                ) : null
              }
            >
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {HEAD_LABELS.map((h) => {
                  const ok = Boolean(health?.heads?.[h.key]);
                  return (
                    <div
                      key={h.key}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-foreground">{h.label}</div>
                        <div className="truncate text-[11px] text-muted-foreground">{h.desc}</div>
                      </div>
                      <HubBadge tone={ok ? "ok" : "err"}>{ok ? "Ready" : "Down"}</HubBadge>
                    </div>
                  );
                })}
              </div>
            </HubPanel>

            <HubPanel
              title="Inference lanes & snapshot"
              subtitle="Concurrency permits and private checkpoint state"
            >
              <div className="flex flex-col gap-2.5">
                {health?.lanes && Object.keys(health.lanes).length > 0 ? (
                  Object.entries(health.lanes).map(([laneKey, lane]) => {
                    const hasPermits =
                      typeof lane.availablePermits === "number" &&
                      typeof lane.capacity === "number";
                    const pct = hasPermits && lane.capacity! > 0
                      ? Math.round(((lane.capacity! - lane.availablePermits!) / lane.capacity!) * 100)
                      : 0;
                    const tone: HubTone = pct >= 85 ? "err" : pct >= 60 ? "warn" : "ok";
                    return (
                      <div
                        key={laneKey}
                        className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium text-foreground">
                            Lane {laneKey}
                          </div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground">
                            {lane.routes?.join(" · ") || lane.mode || "async queue"}
                          </div>
                        </div>
                        <HubBadge tone={hasPermits ? tone : "neutral"}>
                          {hasPermits
                            ? `${lane.availablePermits}/${lane.capacity} free`
                            : "non-blocking"}
                        </HubBadge>
                      </div>
                    );
                  })
                ) : (
                  <div className="py-4 text-center text-xs text-muted-foreground">
                    Start ettin-serve to view live lane permits.
                  </div>
                )}

                <div className="mt-1 flex items-center justify-between rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-[12px]">
                  <div>
                    <div className="font-medium text-foreground">Learning checkpoint snapshot</div>
                    <div className="text-[11px] text-muted-foreground">
                      {dashboard?.available
                        ? `${fmtBytes(dashboard.sizeBytes)} · updated ${fmtDetroit(dashboard.updatedAt)}`
                        : "Not generated yet"}
                    </div>
                  </div>
                  {dashboard?.available ? (
                    <HubButton onClick={() => setTab("dashboard")}>Open</HubButton>
                  ) : (
                    <HubBadge tone="warn">Missing</HubBadge>
                  )}
                </div>
              </div>
            </HubPanel>
          </div>

          {/* Drift, Complexity & Recent Routes */}
          <HubPanel
            title="Live routing & drift telemetry"
            subtitle="Recent Ettin routing decisions and 24h drift signals from telemetry.sqlite"
          >
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div className="flex flex-col gap-3">
                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                    24h task complexity
                  </div>
                  {routing?.complexityCounts.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {routing.complexityCounts.map((c) => (
                        <HubBadge key={c.level} tone="neutral">
                          {c.level}: {c.count}
                        </HubBadge>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground">No complexity tags yet.</div>
                  )}
                </div>
                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                    24h drift signals
                  </div>
                  {routing?.driftCounts.length ? (
                    <div className="flex flex-col gap-1.5">
                      {routing.driftCounts.map((d) => {
                        const max = Math.max(...routing.driftCounts.map((x) => x.count), 1);
                        const w = Math.max(8, Math.round((d.count / max) * 100));
                        return (
                          <div key={d.kind} className="flex flex-col gap-1">
                            <div className="flex items-center justify-between text-[12px]">
                              <span className="truncate font-mono text-foreground">{d.kind}</span>
                              <span className="tabular-nums text-muted-foreground">{d.count}</span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full bg-[#d9480f]"
                                style={{ width: `${w}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground">
                      No drift flags in the last 24h.
                    </div>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto lg:col-span-2">
                <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                  Recent routed decisions
                </div>
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-1.5 pr-2">Time</th>
                      <th className="py-1.5 px-2">Project</th>
                      <th className="py-1.5 px-2">Target</th>
                      <th className="py-1.5 px-2">Size</th>
                      <th className="py-1.5 pl-2">Task</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {(routing?.recentRoutes ?? []).length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="py-5 text-center text-xs text-muted-foreground"
                        >
                          No routed decisions logged yet.
                        </td>
                      </tr>
                    ) : (
                      routing!.recentRoutes.slice(0, 15).map((r) => (
                        <tr key={r.decision_id} className="hover:bg-muted/40">
                          <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-muted-foreground">
                            {fmtDetroit(r.ts, false)}
                          </td>
                          <td
                            className="max-w-[140px] truncate whitespace-nowrap py-1.5 px-2 font-mono text-[11.5px] font-medium"
                            title={r.project ?? ""}
                          >
                            {r.project
                              ? r.project.replace(/^mcp:/, "").length > 14
                                ? `${r.project.replace(/^mcp:/, "").slice(0, 12)}…`
                                : r.project
                              : "—"}
                          </td>
                          <td className="whitespace-nowrap py-1.5 px-2 font-mono text-[11.5px]">
                            {r.chosen_model ?? "?"}
                            {r.chosen_effort ? ` (${r.chosen_effort})` : ""}
                          </td>
                          <td className="py-1.5 px-2">
                            <HubBadge
                              tone={r.task_complexity === "high" ? "warn" : "neutral"}
                            >
                              {r.task_complexity ?? "—"}
                            </HubBadge>
                          </td>
                          <td
                            className="max-w-[260px] truncate py-1.5 pl-2 text-muted-foreground"
                            title={r.prompt_preview ?? ""}
                          >
                            {r.prompt_preview ?? "—"}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </HubPanel>
        </div>
      ) : dashboard?.available ? (
        <div className="flex min-h-[calc(100dvh-130px)] flex-col overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border/70 px-3 py-1.5 text-[11.5px] text-muted-foreground">
            <span>
              Local private snapshot · Overview, Runs, History &amp; Benchmarks
            </span>
            <span className="tabular-nums">
              {fmtBytes(dashboard.sizeBytes)} · updated {fmtDetroit(dashboard.updatedAt)}
            </span>
          </div>
          <iframe
            key={iframeKey}
            title="Ettin Learning Dashboard"
            src={dashboardUrl}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
            className="min-h-[calc(100dvh-170px)] w-full flex-1 border-0 bg-white"
          />
        </div>
      ) : (
        <HubPanel
          title="Learning dashboard snapshot missing"
          subtitle="Run the checkpoint generator in the Ettin repo to build the private local dashboard."
        >
          <p className="text-[13px] text-muted-foreground">
            Generate it locally with{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
              bun dashboard/checkpoint.ts
            </code>{" "}
            inside your Ettin project folder.
          </p>
        </HubPanel>
      )}
    </HubPage>
  );
}
