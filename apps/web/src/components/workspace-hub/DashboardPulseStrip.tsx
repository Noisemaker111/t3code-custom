import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BrainCircuitIcon,
  ChevronRightIcon,
  CpuIcon,
  DatabaseIcon,
  FlameIcon,
  GlobeIcon,
  LayersIcon,
  PenToolIcon,
} from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { HubBadge, HubQuotaSegments, HubSparkline } from "./ui";
import {
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubGet,
  hubPeek,
  prefetchHubBootstrap,
  type AssemblyLineStage,
  type AssemblyStageId,
  type CloudflareSitesResponse,
  type CloudflareWorkersResponse,
  type HotspotNode3D,
  type InsightsReport,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
  type QuotasResponse,
  type SpendResponse,
  type TokenHistoryResponse,
} from "./hubApi";

interface HubThreadSummary {
  id: string;
  projectId: string | null;
  projectTitle: string;
  title: string;
  provider: string | null;
  model: string | null;
  status: string;
  branch: string | null;
  worktreePath: string | null;
  parentThreadId: string | null;
  createdAt: string;
  updatedAt: string;
  t3Url: string;
}

interface HubThreadsResponse {
  threads: HubThreadSummary[];
}

type ThreadFilter = "all" | "working" | "project";

const WORKING_STATUSES = new Set(["queued", "preparing", "starting", "running"]);
const ACTIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

const ASSEMBLY_STAGES: ReadonlyArray<{
  id: AssemblyStageId;
  label: string;
  shortLabel: string;
  color: string;
}> = [
  { id: "context_read", label: "Context & Read", shortLabel: "Read", color: "#0284c7" },
  { id: "reasoning", label: "Reasoning", shortLabel: "Reason", color: "#475569" },
  { id: "doc_drift", label: "Doc Drift", shortLabel: "Drift", color: "#d97706" },
  { id: "edit_patch", label: "Edit & Patch", shortLabel: "Edit", color: "#0d9488" },
  { id: "build_shell", label: "Build & Shell", shortLabel: "Shell", color: "#2563eb" },
  { id: "wait_poll", label: "Wait & Poll", shortLabel: "Wait", color: "#d9480f" },
  { id: "retry_fail", label: "Retry & Fail", shortLabel: "Retry", color: "#dc2626" },
];

const SURFACE_CARD =
  "rounded-xl border border-border/85 bg-card/95 shadow-[0_1px_2px_rgba(15,23,42,0.04),inset_0_1px_0_rgba(255,255,255,0.04)]";

function formatShortModel(model: string | null): string | null {
  if (!model) return null;
  return model
    .replace(/-\d{8}$/, "")
    .replace(/^claude-/, "")
    .replace(/^models\//, "");
}

function formatThreadTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  try {
    const dayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const isToday = dayFmt.format(d) === dayFmt.format(new Date());
    return fmtDetroit(iso, !isToday);
  } catch {
    return fmtDetroit(iso, false);
  }
}

function formatUsd(cost: number): string {
  if (cost >= 100) return `$${Math.round(cost)}`;
  if (cost >= 10) return `$${cost.toFixed(1)}`;
  return `$${cost.toFixed(2)}`;
}

function pickBottleneck(insights: InsightsReport | null): {
  stageLabel: string;
  wastedMs: number;
  failPct: number;
  culprit: string;
  tone: "default" | "warn" | "err";
} {
  if (!insights) {
    return {
      stageLabel: "Scanning",
      wastedMs: 0,
      failPct: 0,
      culprit: "Reading 3d execution traces",
      tone: "default",
    };
  }

  const sevRank = (s: "ok" | "warn" | "hot") => (s === "hot" ? 2 : s === "warn" ? 1 : 0);
  const stages: AssemblyLineStage[] = insights.assemblyLine ?? [];
  const dragPriority = (id: AssemblyStageId) =>
    id === "retry_fail" ? 2 : id === "wait_poll" ? 1 : 0;

  const topStage = [...stages].sort(
    (a, b) =>
      sevRank(b.severity) - sevRank(a.severity) ||
      b.wastedMs - a.wastedMs ||
      dragPriority(b.id) - dragPriority(a.id) ||
      b.failPct - a.failPct,
  )[0];

  const hotspots: HotspotNode3D[] = insights.hotspots3d ?? [];
  const topHotspot = [...hotspots].sort(
    (a, b) =>
      sevRank(b.severity) - sevRank(a.severity) || b.wastedMs - a.wastedMs || b.calls - a.calls,
  )[0];

  const topLoop = insights.repeatedLoops?.[0];
  const culprit = topLoop
    ? `${topLoop.count}x ${topLoop.projectTitle} · ${topLoop.command}`
    : topHotspot
      ? `${topHotspot.project} · ${topHotspot.label}`
      : topStage?.topProject
        ? `${topStage.topProject}${topStage.topTool ? ` · ${topStage.topTool}` : ""}`
        : `${insights.threadsScanned} threads scanned`;

  if (topStage && (topStage.wastedMs > 0 || topStage.severity !== "ok" || topStage.failPct > 0)) {
    return {
      stageLabel: topStage.label,
      wastedMs: topStage.wastedMs || insights.retryWasteMs || insights.totals.waitSmellMs || 0,
      failPct: Math.round(topStage.failPct),
      culprit,
      tone:
        topStage.severity === "hot"
          ? "err"
          : topStage.severity === "warn" || topStage.failPct >= 10
            ? "warn"
            : "default",
    };
  }

  const totalCmds = Math.max(1, insights.totals.commands);
  const failPct = Math.round((insights.totals.failedCommands / totalCmds) * 100);
  return {
    stageLabel: topHotspot ? topHotspot.stageLabel : "Retry & Fail",
    wastedMs: insights.retryWasteMs ?? insights.totals.waitSmellMs ?? 0,
    failPct,
    culprit,
    tone: failPct >= 15 ? "err" : failPct >= 6 ? "warn" : "default",
  };
}

export function DashboardPulseStrip({ projectId }: { projectId: string | null }) {
  const navigate = useNavigate();
  const primaryEnvId = usePrimaryEnvironmentId();

  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("all");

  // 0ms synchronous hydration from hubPeek cache across all 8 workspace datasets
  const [sites, setSites] = useState<CloudflareSitesResponse | null>(() =>
    hubPeek<CloudflareSitesResponse>("/api/telemetry/sites?days=7"),
  );
  const [workers, setWorkers] = useState<CloudflareWorkersResponse | null>(() =>
    hubPeek<CloudflareWorkersResponse>("/api/telemetry/workers"),
  );
  const [spend, setSpend] = useState<SpendResponse | null>(() =>
    hubPeek<SpendResponse>("/api/telemetry/spend"),
  );
  const [quotas, setQuotas] = useState<QuotasResponse | null>(() =>
    hubPeek<QuotasResponse>("/api/tokens/quotas"),
  );
  const [history, setHistory] = useState<TokenHistoryResponse | null>(() =>
    hubPeek<TokenHistoryResponse>("/api/tokens/history"),
  );
  const [insights, setInsights] = useState<InsightsReport | null>(() =>
    hubPeek<InsightsReport>("/api/tokens/insights?days=3"),
  );
  const [projectsAudit, setProjectsAudit] = useState<ProjectsAuditResponse | null>(() =>
    hubPeek<ProjectsAuditResponse>("/api/projects/audit"),
  );
  const [threadsData, setThreadsData] = useState<HubThreadsResponse | null>(() =>
    hubPeek<HubThreadsResponse>("/api/threads?limit=24"),
  );
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const hasAnyCached = Boolean(
      hubPeek("/api/telemetry/sites?days=7") ||
        hubPeek("/api/telemetry/workers") ||
        hubPeek("/api/telemetry/spend") ||
        hubPeek("/api/tokens/quotas") ||
        hubPeek("/api/tokens/history") ||
        hubPeek("/api/tokens/insights?days=3") ||
        hubPeek("/api/projects/audit") ||
        hubPeek("/api/threads?limit=24"),
    );

    void prefetchHubBootstrap().then(() => {
      if (cancelled) return;
      const seedIfMissing = <T,>(
        path: string,
        setter: (fn: (prev: T | null) => T | null) => void,
      ) => {
        const val = hubPeek<T>(path);
        if (val) {
          setOffline(false);
          setter((prev) => prev ?? val);
        }
      };
      seedIfMissing<CloudflareSitesResponse>("/api/telemetry/sites?days=7", setSites);
      seedIfMissing<CloudflareWorkersResponse>("/api/telemetry/workers", setWorkers);
      seedIfMissing<SpendResponse>("/api/telemetry/spend", setSpend);
      seedIfMissing<QuotasResponse>("/api/tokens/quotas", setQuotas);
      seedIfMissing<TokenHistoryResponse>("/api/tokens/history", setHistory);
      seedIfMissing<InsightsReport>("/api/tokens/insights?days=3", setInsights);
      seedIfMissing<ProjectsAuditResponse>("/api/projects/audit", setProjectsAudit);
    });

    let failedCount = 0;
    const onErr = () => {
      failedCount++;
      if (!cancelled && failedCount >= 8 && !hasAnyCached) {
        setOffline(true);
      }
    };

    const fetchSilent = <T,>(path: string, setter: (v: T) => void) => {
      void hubGet<T>(path)
        .then((d) => {
          if (!cancelled) {
            setOffline(false);
            setter(d);
          }
        })
        .catch(onErr);
    };

    fetchSilent<CloudflareSitesResponse>("/api/telemetry/sites?days=7", setSites);
    fetchSilent<CloudflareWorkersResponse>("/api/telemetry/workers", setWorkers);
    fetchSilent<SpendResponse>("/api/telemetry/spend", setSpend);
    fetchSilent<QuotasResponse>("/api/tokens/quotas", setQuotas);
    fetchSilent<TokenHistoryResponse>("/api/tokens/history", setHistory);
    fetchSilent<InsightsReport>("/api/tokens/insights?days=3", setInsights);
    fetchSilent<ProjectsAuditResponse>("/api/projects/audit", setProjectsAudit);
    fetchSilent<HubThreadsResponse>("/api/threads?limit=24", setThreadsData);

    return () => {
      cancelled = true;
    };
  }, []);

  // Reset "This Project" filter back to "all" if projectId becomes null
  useEffect(() => {
    if (!projectId && threadFilter === "project") {
      setThreadFilter("all");
    }
  }, [projectId, threadFilter]);

  const threads = threadsData?.threads ?? [];
  const runningThreads = useMemo(
    () => threads.filter((t) => ACTIVE_STATUSES.has(t.status)),
    [threads],
  );
  const activeProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of threads) {
      if (t.projectId) ids.add(t.projectId);
    }
    return ids;
  }, [threads]);

  const filteredThreads = useMemo(() => {
    if (threadFilter === "working") {
      return threads.filter((t) => ACTIVE_STATUSES.has(t.status)).slice(0, 8);
    }
    if (threadFilter === "project" && projectId) {
      return threads.filter((t) => t.projectId === projectId).slice(0, 8);
    }
    // Keep active/working threads surfaced first, then most recently updated
    return [...threads]
      .sort((a, b) => {
        const aAct = ACTIVE_STATUSES.has(a.status) ? 1 : 0;
        const bAct = ACTIVE_STATUSES.has(b.status) ? 1 : 0;
        if (aAct !== bAct) return bAct - aAct;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, 8);
  }, [threads, threadFilter, projectId]);

  const activitySpark = useMemo(() => {
    const pts = insights?.timeline ?? [];
    if (pts.length >= 2) {
      return pts.slice(-16).map((b) => b.commands + b.toolCalls + b.thoughts);
    }
    const days = history?.byDay ?? [];
    if (days.length >= 2) {
      return days.slice(-14).map((d) => d.totalTokens);
    }
    return [];
  }, [insights, history]);

  const trafficSpark = useMemo(() => {
    const daily = sites?.dailyCombined ?? [];
    if (daily.length < 2) return [];
    const views = daily.map((d) => d.pageViews);
    return views.some((v) => v > 0) ? views : daily.map((d) => d.requests);
  }, [sites]);

  const { tokens30d, cost30d } = useMemo(() => {
    const days = (history?.byDay ?? []).slice(-30);
    let tokens = 0;
    let cost = 0;
    for (const d of days) {
      tokens += d.totalTokens || 0;
      cost += d.costUsd || 0;
    }
    return { tokens30d: tokens, cost30d: cost };
  }, [history]);

  const sortedPools = useMemo(() => {
    const raw = (quotas?.data?.pools ?? []).filter((p) => typeof p.usedPct === "number");
    return [...raw].sort((a, b) => (b.usedPct ?? 0) - (a.usedPct ?? 0));
  }, [quotas]);
  const topPool = sortedPools[0] ?? null;
  const topPoolPct = topPool ? Math.round(topPool.usedPct ?? 0) : null;

  const anomalies = spend?.data?.anomalies ?? [];
  const bottleneck = useMemo(() => pickBottleneck(insights), [insights]);

  const assemblyStages = useMemo(() => {
    const byId = new Map((insights?.assemblyLine ?? []).map((s) => [s.id, s]));
    const rows = ASSEMBLY_STAGES.map((meta) => {
      const s = byId.get(meta.id);
      return {
        ...meta,
        sharePct: s?.sharePct ?? 0,
        totalMs: s?.totalMs ?? 0,
        wastedMs: s?.wastedMs ?? 0,
        failPct: s?.failPct ?? 0,
        count: s?.count ?? 0,
        severity: s?.severity ?? ("ok" as const),
      };
    });
    const totalShare = rows.reduce((acc, r) => acc + r.sharePct, 0);
    return { rows, hasData: totalShare > 0 };
  }, [insights]);

  const topDragStage = useMemo(() => {
    if (!assemblyStages.hasData) return null;
    return (
      [...assemblyStages.rows].sort(
        (a, b) => b.wastedMs - a.wastedMs || b.failPct - a.failPct || b.sharePct - a.sharePct,
      )[0] ?? null
    );
  }, [assemblyStages]);

  const siteByDomain = useMemo(() => {
    const map = new Map<string, CloudflareSitesResponse["sites"][number]>();
    for (const s of sites?.sites ?? []) {
      map.set(s.domain.toLowerCase(), s);
    }
    return map;
  }, [sites]);

  const workerReqsByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const w of workers?.workers ?? []) {
      const key = (w.projectTitle ?? w.scriptName).toLowerCase();
      map.set(key, (map.get(key) ?? 0) + (w.requests7d || 0));
    }
    return map;
  }, [workers]);

  const topProjects = useMemo(() => {
    const list = projectsAudit?.projects ?? [];
    return [...list].sort((a, b) => a.rank - b.rank).slice(0, 6);
  }, [projectsAudit]);

  const openThread = (threadId: string) => {
    if (!primaryEnvId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: primaryEnvId, threadId },
    });
  };

  if (offline) {
    return (
      <div className={`${SURFACE_CARD} px-4 py-3 text-xs text-muted-foreground`}>
        Local data service is not running on port 3775. Start it with{" "}
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
          bun tools/hub.ts serve
        </code>{" "}
        in customize to populate Telemetry, Analytics, Token Control, and Whiteboard.
      </div>
    );
  }

  const activeProjectsCount = projectsAudit?.summary.totalProjects ?? activeProjectIds.size;
  const recentTurnOps = insights
    ? insights.totals.commands + insights.totals.toolCalls + insights.totals.fileChanges
    : null;
  const topLeads = (insights?.leads ?? []).slice(0, 2);

  return (
    <div className="flex flex-col gap-3.5 pb-4">
      {/* Section 1 — 4 Executive Pulse Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {/* Card 1: Active Work & Fleet */}
        <button
          type="button"
          onClick={() => {
            const target = runningThreads[0] ?? threads[0];
            if (target && primaryEnvId) {
              openThread(target.id);
            } else {
              void navigate({ to: "/token-control" });
            }
          }}
          className={`${SURFACE_CARD} group flex min-w-0 cursor-pointer flex-col justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium text-muted-foreground">
              <LayersIcon className="size-3.5 shrink-0 text-[#f05a1f]" />
              <span className="truncate">Active Work &amp; Fleet</span>
            </span>
            <HubBadge tone={runningThreads.length > 0 ? "accent" : "neutral"}>
              {runningThreads.length > 0 ? `${runningThreads.length} working` : "Idle"}
            </HubBadge>
          </div>
          <div className="flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[22px] font-bold leading-none tracking-tight tabular-nums text-foreground">
                  {threadsData ? runningThreads.length : "—"}
                </span>
                <span className="text-[12px] font-medium text-muted-foreground">
                  {runningThreads.length === 1 ? "thread" : "threads"}
                </span>
              </div>
              <div className="mt-1 truncate text-[11px] text-muted-foreground tabular-nums">
                {activeProjectsCount} projects
                {recentTurnOps !== null ? ` · ${fmtCompact(recentTurnOps)} ops (3d)` : ""}
              </div>
            </div>
            <div className="shrink-0">
              <HubSparkline values={activitySpark} color="#f05a1f" width={72} height={24} />
            </div>
          </div>
        </button>

        {/* Card 2: Edge Traffic & Workers (7d) */}
        <button
          type="button"
          onClick={() => void navigate({ to: "/telemetry" })}
          className={`${SURFACE_CARD} group flex min-w-0 cursor-pointer flex-col justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium text-muted-foreground">
              <GlobeIcon className="size-3.5 shrink-0 text-[#2563eb]" />
              <span className="truncate">Edge Traffic (7d)</span>
            </span>
            {spend ? (
              <HubBadge tone={anomalies.length > 0 ? "err" : "ok"}>
                {anomalies.length > 0
                  ? `${anomalies.length} alert${anomalies.length === 1 ? "" : "s"}`
                  : "Caps clear"}
              </HubBadge>
            ) : (
              <HubBadge tone="neutral">Syncing</HubBadge>
            )}
          </div>
          <div className="flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[22px] font-bold leading-none tracking-tight tabular-nums text-foreground">
                  {sites ? fmtCompact(sites.totals.pageViews) : "—"}
                </span>
                <span className="text-[12px] font-medium text-muted-foreground">views</span>
              </div>
              <div className="mt-1 truncate text-[11px] text-muted-foreground tabular-nums">
                {workers ? `${fmtCompact(workers.totals.requests7d)} worker reqs` : "Syncing workers"}
                {sites ? ` · ${sites.sites.length} sites` : ""}
              </div>
            </div>
            <div className="shrink-0">
              <HubSparkline values={trafficSpark} color="#2563eb" width={72} height={24} />
            </div>
          </div>
        </button>

        {/* Card 3: AI Plan Pools & 30d Burn */}
        <button
          type="button"
          onClick={() => void navigate({ to: "/token-control" })}
          className={`${SURFACE_CARD} group flex min-w-0 cursor-pointer flex-col justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium text-muted-foreground">
              <CpuIcon className="size-3.5 shrink-0 text-[#0d9488]" />
              <span className="truncate">AI Pools &amp; 30d Burn</span>
            </span>
            <HubBadge
              tone={
                topPoolPct !== null && topPoolPct >= 90
                  ? "err"
                  : topPoolPct !== null && topPoolPct >= 70
                    ? "warn"
                    : "neutral"
              }
            >
              {topPoolPct !== null ? `${topPoolPct}% peak` : "Syncing"}
            </HubBadge>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[22px] font-bold leading-none tracking-tight tabular-nums text-foreground">
                  {history ? fmtCompact(tokens30d) : "—"}
                </span>
                <span className="text-[12px] font-medium text-muted-foreground">tok</span>
              </div>
              <span className="text-[12.5px] font-semibold tabular-nums text-foreground/90">
                {history ? formatUsd(cost30d) : ""}
              </span>
            </div>
            {topPool ? (
              <div className="flex items-center gap-2">
                <div
                  className="grid h-1.5 w-16 shrink-0 gap-0.5"
                  style={{ gridTemplateColumns: "repeat(10, minmax(0, 1fr))" }}
                >
                  {Array.from({ length: 10 }, (_, i) => {
                    const filled = Math.round(((topPoolPct ?? 0) / 100) * 10);
                    const fillCls =
                      (topPoolPct ?? 0) >= 90
                        ? "bg-red-500"
                        : (topPoolPct ?? 0) >= 70
                          ? "bg-amber-500"
                          : "bg-blue-500";
                    return (
                      <span
                        key={i}
                        className={`rounded-[1.5px] ${i < filled ? fillCls : "bg-muted"}`}
                      />
                    );
                  })}
                </div>
                <span className="truncate text-[11px] text-muted-foreground tabular-nums">
                  {topPool.name} · {fmtDetroit(topPool.resetsAt, false)}
                </span>
              </div>
            ) : (
              <div className="truncate text-[11px] text-muted-foreground">Syncing plan quotas</div>
            )}
          </div>
        </button>

        {/* Card 4: Assembly-Line Bottleneck (3d) */}
        <button
          type="button"
          onClick={() => void navigate({ to: "/token-control" })}
          className={`${SURFACE_CARD} group flex min-w-0 cursor-pointer flex-col justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium text-muted-foreground">
              <FlameIcon className="size-3.5 shrink-0 text-amber-500" />
              <span className="truncate">Bottleneck (3d)</span>
            </span>
            <HubBadge
              tone={
                bottleneck.tone === "err"
                  ? "err"
                  : bottleneck.tone === "warn"
                    ? "warn"
                    : "neutral"
              }
            >
              {insights ? `${bottleneck.failPct}% fail` : "Scanning"}
            </HubBadge>
          </div>
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <span
                className={`truncate text-[20px] font-bold leading-tight tracking-tight tabular-nums ${
                  bottleneck.tone === "err"
                    ? "text-destructive"
                    : bottleneck.tone === "warn"
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-foreground"
                }`}
              >
                {bottleneck.wastedMs > 0 ? fmtMs(bottleneck.wastedMs) : bottleneck.stageLabel}
              </span>
              {bottleneck.wastedMs > 0 ? (
                <span className="truncate text-[12px] font-medium text-muted-foreground">
                  {bottleneck.stageLabel}
                </span>
              ) : null}
            </div>
            <div
              className="mt-1 truncate text-[11px] text-muted-foreground"
              title={bottleneck.culprit}
            >
              {bottleneck.culprit}
            </div>
          </div>
        </button>
      </div>

      {/* Section 2 — 3-Column Deep Operational Deck */}
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        {/* Left (5 cols): Active Work & Recent Threads */}
        <section className={`${SURFACE_CARD} flex min-w-0 flex-col gap-2.5 p-3.5 lg:col-span-5`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold tracking-tight text-foreground">
                Active Work &amp; Recent Threads
              </h2>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                {runningThreads.length > 0
                  ? `${runningThreads.length} in flight · ${threads.length} recent`
                  : `${threads.length} recent threads · 1-click jump`}
              </p>
            </div>
            <div className="inline-flex items-center rounded-lg border border-border/80 bg-muted/55 p-0.5 text-[11px]">
              {(
                [
                  { id: "all", label: "All" },
                  { id: "working", label: `Working${runningThreads.length > 0 ? ` (${runningThreads.length})` : ""}` },
                  ...(projectId ? [{ id: "project" as const, label: "This Project" }] : []),
                ] as ReadonlyArray<{ id: ThreadFilter; label: string }>
              ).map((tab) => {
                const active = threadFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setThreadFilter(tab.id)}
                    className={`whitespace-nowrap rounded-[6px] px-2 py-0.5 font-medium transition-colors ${
                      active
                        ? "bg-card text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {filteredThreads.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-lg bg-muted/30 px-3 py-8 text-center text-[12px] text-muted-foreground">
              <span>
                {threadFilter === "working"
                  ? "No threads currently running."
                  : threadFilter === "project"
                    ? "No recent threads in this project yet."
                    : threadsData
                      ? "No recent threads found."
                      : "Loading recent threads…"}
              </span>
              {threadFilter !== "all" ? (
                <button
                  type="button"
                  onClick={() => setThreadFilter("all")}
                  className="text-[11.5px] font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                >
                  Show all recent threads
                </button>
              ) : null}
            </div>
          ) : (
            <div className="divide-y divide-border/55">
              {filteredThreads.map((t) => {
                const isWorking = WORKING_STATUSES.has(t.status);
                const isWaiting = t.status === "waiting";
                const shortModel = formatShortModel(t.model);
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={!primaryEnvId}
                    onClick={() => openThread(t.id)}
                    className="group flex w-full cursor-pointer items-center gap-2.5 px-1.5 py-2 text-left transition-colors first:pt-1 last:pb-1 hover:rounded-lg hover:bg-muted/55 disabled:cursor-default"
                  >
                    <span
                      className={`mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-semibold leading-none ${
                        isWorking
                          ? "border-orange-500/30 bg-orange-500/12 text-orange-700 dark:text-orange-300"
                          : isWaiting
                            ? "border-amber-500/30 bg-amber-500/14 text-amber-700 dark:text-amber-300"
                            : "border-transparent bg-muted text-muted-foreground"
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full ${
                          isWorking
                            ? "bg-[#f05a1f]"
                            : isWaiting
                              ? "bg-amber-500"
                              : "bg-muted-foreground/50"
                        }`}
                      />
                      {isWorking ? "Working" : isWaiting ? "Waiting" : "Done"}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-medium text-foreground">
                        {t.title}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="max-w-[120px] truncate rounded bg-muted/80 px-1.5 py-px font-medium text-foreground/80">
                          {t.projectTitle}
                        </span>
                        {shortModel ? (
                          <span className="max-w-[115px] truncate font-mono text-[10.5px] text-muted-foreground/90">
                            {shortModel}
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 tabular-nums text-[10.5px]">
                          {formatThreadTime(t.updatedAt)}
                        </span>
                      </div>
                    </div>

                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground/70" />
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Center (4 cols): Top Projects Pulse */}
        <section className={`${SURFACE_CARD} flex min-w-0 flex-col gap-2.5 p-3.5 lg:col-span-4`}>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold tracking-tight text-foreground">
                Top Projects Pulse
              </h2>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                {projectsAudit
                  ? `${projectsAudit.summary.cloudflareConnected} CF · ${projectsAudit.summary.databuddyConnected} Databuddy · ${projectsAudit.summary.structuredLoggingCount} structured`
                  : "Syncing project audit"}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void navigate({ to: "/analytics" })}
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span>All {projectsAudit?.summary.totalProjects ?? ""}</span>
              <ArrowUpRightIcon className="size-3" />
            </button>
          </div>

          {topProjects.length === 0 ? (
            <div className="flex flex-1 items-center justify-center rounded-lg bg-muted/30 px-3 py-8 text-[12px] text-muted-foreground">
              {projectsAudit ? "No projects audited yet." : "Loading projects…"}
            </div>
          ) : (
            <div className="divide-y divide-border/55">
              {topProjects.map((p: ProjectSourceAudit) => {
                const matchedDomain = p.domains
                  .map((d) => siteByDomain.get(d.toLowerCase()))
                  .find(Boolean);
                const sparkVals = matchedDomain
                  ? matchedDomain.daily.map((pt) =>
                      matchedDomain.pageViews > 0 ? pt.pageViews : pt.requests,
                    )
                  : [];
                const workerReqs =
                  p.cloudflare.workerInvocations7d ||
                  workerReqsByProject.get(p.title.toLowerCase()) ||
                  0;

                let primaryMetric: string;
                let metricSub: string;
                if (p.cloudflare.pageViews7d > 0) {
                  primaryMetric = `${fmtCompact(p.cloudflare.pageViews7d)} views`;
                  metricSub = `${fmtCompact(p.cloudflare.uniques7d)} uniques`;
                } else if (workerReqs > 0) {
                  primaryMetric = `${fmtCompact(workerReqs)} reqs`;
                  metricSub = `${p.workerNames.length || 1} worker${p.workerNames.length === 1 ? "" : "s"}`;
                } else if (p.cloudflare.requests7d > 0) {
                  primaryMetric = `${fmtCompact(p.cloudflare.requests7d)} reqs`;
                  metricSub = p.domains[0] ?? p.framework;
                } else {
                  primaryMetric = `${p.recentThreads} ${p.recentThreads === 1 ? "thread" : "threads"}`;
                  metricSub = p.framework || p.kind;
                }

                const hasObs =
                  p.logging.cloudflareObservability || p.logging.level === "structured";
                const hasDatabuddy =
                  p.analytics.connected && p.analytics.provider === "databuddy";
                const needsSetup =
                  (p.kind === "web" && !p.analytics.connected) ||
                  (!p.cloudflare.connected && !hasObs && !hasDatabuddy);
                const isCurrent = Boolean(projectId && p.projectId === projectId);

                return (
                  <div
                    key={p.slug}
                    className="flex flex-col gap-1.5 py-2 first:pt-1 last:pb-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void navigate({
                            to: p.kind === "web" || hasDatabuddy ? "/analytics" : "/telemetry",
                          })
                        }
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left hover:opacity-80"
                      >
                        <span className="w-5 shrink-0 text-[11px] font-semibold tabular-nums text-muted-foreground">
                          #{p.rank}
                        </span>
                        <span
                          className={`truncate text-[12.5px] font-medium ${
                            isCurrent ? "text-[#f05a1f]" : "text-foreground"
                          }`}
                        >
                          {p.title}
                        </span>
                        {p.activeThreads > 0 ? (
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-[#f05a1f]"
                            title={`${p.activeThreads} active thread(s)`}
                          />
                        ) : null}
                      </button>

                      <div className="flex shrink-0 items-center gap-2">
                        {sparkVals.length >= 2 ? (
                          <HubSparkline values={sparkVals} color="#2563eb" width={46} height={16} />
                        ) : null}
                        <span className="text-right text-[12px] font-semibold tabular-nums text-foreground">
                          {primaryMetric}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pl-6">
                      <span className="truncate text-[11px] text-muted-foreground">{metricSub}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        {p.cloudflare.connected ? <HubBadge tone="ok">CF</HubBadge> : null}
                        {hasDatabuddy ? <HubBadge tone="info">Databuddy</HubBadge> : null}
                        {hasObs ? <HubBadge tone="ok">Obs</HubBadge> : null}
                        {needsSetup ? (
                          <button
                            type="button"
                            onClick={() =>
                              void navigate({
                                to: p.kind === "web" ? "/analytics" : "/telemetry",
                              })
                            }
                            className="cursor-pointer rounded-[5px] border border-amber-500/30 bg-amber-500/12 px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                          >
                            Add setup
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right (3 cols): Bottlenecks, Guardrails & Plan Quotas */}
        <section className={`${SURFACE_CARD} flex min-w-0 flex-col gap-3 p-3.5 lg:col-span-3`}>
          {/* Block A: 7-stage Mini Assembly-Line Wall-Time Bar */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[13px] font-semibold tracking-tight text-foreground">
                Wall-Time &amp; Quotas
              </h2>
              <button
                type="button"
                onClick={() => void navigate({ to: "/token-control" })}
                className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <span>Inspect</span>
                <ArrowUpRightIcon className="size-3" />
              </button>
            </div>

            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
              {assemblyStages.hasData ? (
                assemblyStages.rows
                  .filter((r) => r.sharePct > 0)
                  .map((r) => (
                    <span
                      key={r.id}
                      style={{ width: `${Math.max(r.sharePct, 2)}%`, background: r.color }}
                      className="h-full first:rounded-l-full last:rounded-r-full"
                      title={`${r.label}: ${Math.round(r.sharePct)}% · ${fmtMs(r.totalMs)} · ${Math.round(r.failPct)}% fail`}
                    />
                  ))
              ) : (
                <span className="h-full w-full bg-muted" />
              )}
            </div>

            <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-[10.5px] text-muted-foreground tabular-nums">
              {assemblyStages.rows.map((r) => (
                <span key={r.id} className="inline-flex items-center gap-1">
                  <span
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ background: r.color }}
                  />
                  <span>{r.shortLabel}</span>
                  <span className="font-medium text-foreground/85">{Math.round(r.sharePct)}%</span>
                </span>
              ))}
            </div>

            {topDragStage ? (
              <div className="truncate rounded-md bg-muted/55 px-2 py-1 text-[11px] text-muted-foreground tabular-nums">
                Top drag:{" "}
                <span className="font-semibold text-foreground">{topDragStage.label}</span>
                {topDragStage.wastedMs > 0
                  ? ` · ${fmtMs(topDragStage.wastedMs)} wasted`
                  : ` · ${Math.round(topDragStage.sharePct)}% wall`}
              </div>
            ) : null}
          </div>

          {/* Block B: Spend Guardrails + Top 2 Ranked Outlier Leads */}
          <div className="flex flex-col gap-1.5 border-t border-border/65 pt-2.5">
            {anomalies.length > 0 ? (
              <button
                type="button"
                onClick={() => void navigate({ to: "/telemetry" })}
                className="flex w-full cursor-pointer items-start gap-2 rounded-r-md border-l-2 border-red-500 bg-red-500/10 px-2 py-1.5 text-left transition-colors hover:bg-red-500/15"
              >
                <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-red-600 dark:text-red-400" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11.5px] font-semibold text-red-700 dark:text-red-300">
                    {anomalies[0]!.service} guardrail
                  </div>
                  <div className="line-clamp-2 text-[10.5px] leading-snug text-red-700/85 dark:text-red-300/85">
                    {anomalies[0]!.message}
                  </div>
                </div>
              </button>
            ) : null}

            {topLeads.length > 0 ? (
              <div className="flex flex-col gap-1">
                {topLeads.map((lead) => (
                  <button
                    key={lead.id}
                    type="button"
                    onClick={() => void navigate({ to: "/token-control" })}
                    className="flex w-full cursor-pointer items-start gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/60"
                  >
                    <span
                      className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                        lead.severity === "high"
                          ? "bg-red-500"
                          : lead.severity === "medium"
                            ? "bg-amber-500"
                            : "bg-slate-400"
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11.5px] font-medium text-foreground">
                        {lead.title}
                      </div>
                      <div className="truncate text-[10.5px] text-muted-foreground tabular-nums">
                        {lead.wastedMinutes > 0 ? `${lead.wastedMinutes}m · ` : ""}
                        {lead.occurrences}x · {lead.area}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">
                {insights ? "No active friction leads in 3d." : "Scanning leads…"}
              </div>
            )}
          </div>

          {/* Block C: AI Plan Pool Segmented Bars */}
          <div className="mt-auto flex flex-col gap-1.5 border-t border-border/65 pt-2.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>AI Plan Pools</span>
              <span className="tabular-nums">
                {topPool ? `Resets ${fmtDetroit(topPool.resetsAt, false)}` : ""}
              </span>
            </div>
            {sortedPools.length > 0 ? (
              <div className="space-y-1.5 [&>div]:grid-cols-[minmax(0,1fr)_34px_56px_38px] [&>div]:gap-1.5">
                {sortedPools.slice(0, 4).map((pool) => {
                  const pct = Math.round(pool.usedPct ?? 0);
                  return (
                    <HubQuotaSegments
                      key={pool.id}
                      label={pool.name}
                      valueLabel={`${pct}%`}
                      pct={pct}
                      segments={10}
                      status={pct >= 90 ? "Cap" : pct >= 70 ? "High" : "OK"}
                    />
                  );
                })}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">Syncing plan quotas…</div>
            )}
          </div>
        </section>
      </div>

      {/* Section 3 — Quick Command Strip */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => void navigate({ to: "/ettin" })}
          className={`${SURFACE_CARD} group flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/12 text-violet-600 dark:text-violet-400">
              <BrainCircuitIcon className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold text-foreground">Ettin</div>
              <div className="truncate text-[11px] text-muted-foreground">
                Live brain · learning history
              </div>
            </div>
          </div>
          <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground" />
        </button>

        <button
          type="button"
          onClick={() => void navigate({ to: "/telemetry" })}
          className={`${SURFACE_CARD} group flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-blue-500/12 text-blue-600 dark:text-blue-400">
              <ActivityIcon className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold text-foreground">
                Telemetry &amp; Analytics
              </div>
              <div className="truncate text-[11px] text-muted-foreground tabular-nums">
                {sites ? `${sites.sites.length} sites` : "Sites"} ·{" "}
                {workers ? `${workers.totals.workers} workers` : "Workers"} ·{" "}
                {projectsAudit ? `${projectsAudit.summary.totalProjects} proj` : "Audit"}
              </div>
            </div>
          </div>
          <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground" />
        </button>

        <button
          type="button"
          onClick={() => void navigate({ to: "/token-control" })}
          className={`${SURFACE_CARD} group flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-orange-500/12 text-[#d9480f] dark:text-[#ff8552]">
              <DatabaseIcon className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold text-foreground">
                Token Control
              </div>
              <div className="truncate text-[11px] text-muted-foreground tabular-nums">
                Quotas · GCP · {insights ? `${insights.threadsScanned} traces` : "agents"}
              </div>
            </div>
          </div>
          <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground" />
        </button>

        <button
          type="button"
          onClick={() => void navigate({ to: "/design" })}
          className={`${SURFACE_CARD} group flex cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-card`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-teal-500/14 text-teal-600 dark:text-teal-400">
              <PenToolIcon className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold text-foreground">Design</div>
              <div className="truncate text-[11px] text-muted-foreground">
                Quilt canvas · MCP projects
              </div>
            </div>
          </div>
          <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground" />
        </button>
      </div>
    </div>
  );
}
