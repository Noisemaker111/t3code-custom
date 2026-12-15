import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  HubBadge,
  HubButton,
  HubDateRangePill,
  HubKpiCard,
  HubMultiLineChart,
  HubPage,
  HubPanel,
  HubQuotaSegments,
  HubSegmented,
  HubSparkline,
  HubThoughtScatter,
  type HubTone,
} from "./ui";
import { ASSEMBLY_STAGE_ORDER, HubHotspotMap3D } from "./HubHotspotMap3D";
import {
  SERIES_COLORS,
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubGet,
  hubPeek,
  type AssemblyLineStage,
  type AssemblyStageId,
  type HotspotNode3D,
  type InsightsReport,
  type QuotasResponse,
  type ThoughtCategory,
  type TokenHistoryResponse,
  type TurnItemRecord,
} from "./hubApi";

const THOUGHT_META: Record<ThoughtCategory, { label: string; tone: HubTone }> = {
  stuck_or_confusion: { label: "Outlier / stuck", tone: "err" },
  doc_or_rule_drift: { label: "Doc gap", tone: "warn" },
  retry_or_workaround: { label: "Tool retry", tone: "accent" },
  tooling_or_env_friction: { label: "Env friction", tone: "err" },
  verification_and_proof: { label: "Verify", tone: "info" },
  architecture_and_planning: { label: "Design", tone: "info" },
  routine: { label: "Routine", tone: "neutral" },
};

const STAGE_META: Record<
  AssemblyStageId,
  { label: string; shortLabel: string; tone: HubTone; barColor: string }
> = {
  context_read: { label: "Context & Read", shortLabel: "Context", tone: "info", barColor: "#0284c7" },
  reasoning: { label: "Reasoning", shortLabel: "Reason", tone: "neutral", barColor: "#475569" },
  doc_drift: { label: "Doc Drift", shortLabel: "Doc Drift", tone: "warn", barColor: "#d97706" },
  edit_patch: { label: "Edit & Patch", shortLabel: "Edit", tone: "ok", barColor: "#0d9488" },
  build_shell: { label: "Build & Shell", shortLabel: "Shell", tone: "info", barColor: "#2563eb" },
  wait_poll: { label: "Wait & Poll", shortLabel: "Wait", tone: "accent", barColor: "#d9480f" },
  retry_fail: { label: "Retry & Fail", shortLabel: "Retry", tone: "err", barColor: "#dc2626" },
};

type SubTab = "overview" | "quotas" | "tools" | "thoughts";
type RightVizMode = "3d" | "2d";

function classifyItemStage(item: TurnItemRecord): AssemblyStageId {
  const isFail =
    item.status === "failed" ||
    (item.exitCode !== null && item.exitCode !== 0) ||
    item.type === "error";
  if (
    isFail ||
    item.thoughtCategories.includes("retry_or_workaround") ||
    item.outlierFlags.includes("repeat_loop")
  ) {
    return "retry_fail";
  }
  const cmdOrTool = `${item.toolName ?? ""} ${item.input ?? ""} ${item.title ?? ""}`.toLowerCase();
  if (
    item.outlierFlags.includes("wait_smell") ||
    /\b(sleep|watch|wait|poll|start-sleep|tail -f|gh run watch)\b/.test(cmdOrTool)
  ) {
    return "wait_poll";
  }
  if (item.thoughtCategories.includes("doc_or_rule_drift")) {
    return "doc_drift";
  }
  if (item.type === "reasoning") {
    return "reasoning";
  }
  if (
    item.type === "file_change" ||
    /\b(edit|write|patch|apply|create|delete|replace)\b/.test(cmdOrTool)
  ) {
    return "edit_patch";
  }
  if (
    /\b(read|grep|glob|find|search|ls|dir|cat|head|tail|rg|git status|git log|git diff)\b/.test(
      cmdOrTool,
    )
  ) {
    return "context_read";
  }
  return "build_shell";
}

function deriveAssemblyLine(insights: InsightsReport | null): AssemblyLineStage[] {
  if (insights?.assemblyLine && insights.assemblyLine.length > 0) {
    const byId = new Map(insights.assemblyLine.map((s) => [s.id, s]));
    return ASSEMBLY_STAGE_ORDER.map((meta) => {
      const found = byId.get(meta.id);
      if (found) return found;
      return {
        id: meta.id,
        label: meta.label,
        count: 0,
        totalMs: 0,
        sharePct: 0,
        p50Ms: 0,
        p95Ms: 0,
        failCount: 0,
        failPct: 0,
        wastedMs: 0,
        topTool: null,
        topProject: null,
        severity: "ok",
      };
    });
  }

  const acc = new Map<
    AssemblyStageId,
    {
      count: number;
      totalMs: number;
      failCount: number;
      p95Ms: number;
      wastedMs: number;
      topTool: string | null;
      topToolMs: number;
      topProject: string | null;
    }
  >();
  for (const s of ASSEMBLY_STAGE_ORDER) {
    acc.set(s.id, {
      count: 0,
      totalMs: 0,
      failCount: 0,
      p95Ms: 0,
      wastedMs: 0,
      topTool: null,
      topToolMs: 0,
      topProject: null,
    });
  }

  if (insights) {
    for (const t of insights.toolStats) {
      const fp = t.count > 0 ? (t.failedCount / t.count) * 100 : 0;
      const lower = t.name.toLowerCase();
      let stage: AssemblyStageId = "build_shell";
      if (/\b(watch|wait|sleep|poll)\b/.test(lower)) stage = "wait_poll";
      else if (fp >= 25) stage = "retry_fail";
      else if (/\b(read|grep|glob|find|search|ls|rg|git status|git diff)\b/.test(lower)) stage = "context_read";
      else if (/\b(edit|write|patch|apply|replace)\b/.test(lower)) stage = "edit_patch";

      const slot = acc.get(stage)!;
      slot.count += t.count;
      slot.totalMs += t.totalMs;
      slot.failCount += t.failedCount;
      slot.p95Ms = Math.max(slot.p95Ms, t.p95Ms);
      slot.wastedMs += Math.round(
        t.totalMs * (stage === "wait_poll" ? 0.65 : stage === "retry_fail" ? 0.85 : (fp / 100) * 0.7),
      );
      if (t.totalMs > slot.topToolMs) {
        slot.topToolMs = t.totalMs;
        slot.topTool = t.name;
      }
    }

    const tb = insights.thoughtBreakdown;
    if (tb.doc_or_rule_drift) {
      const slot = acc.get("doc_drift")!;
      slot.count += tb.doc_or_rule_drift.count;
      slot.totalMs += tb.doc_or_rule_drift.totalMs;
      slot.wastedMs += Math.round(tb.doc_or_rule_drift.totalMs * 0.6);
      slot.topTool = slot.topTool ?? "doc drift";
    }
    if (tb.retry_or_workaround) {
      const slot = acc.get("retry_fail")!;
      slot.count += tb.retry_or_workaround.count;
      slot.totalMs += tb.retry_or_workaround.totalMs;
      slot.wastedMs += Math.round(tb.retry_or_workaround.totalMs * 0.75);
    }
    const reasonMs =
      (tb.routine?.totalMs ?? 0) +
      (tb.stuck_or_confusion?.totalMs ?? 0) +
      (tb.architecture_and_planning?.totalMs ?? 0) +
      (tb.verification_and_proof?.totalMs ?? 0);
    const reasonCount =
      (tb.routine?.count ?? 0) +
      (tb.stuck_or_confusion?.count ?? 0) +
      (tb.architecture_and_planning?.count ?? 0) +
      (tb.verification_and_proof?.count ?? 0);
    if (reasonCount > 0) {
      const slot = acc.get("reasoning")!;
      slot.count += reasonCount;
      slot.totalMs += reasonMs;
      slot.wastedMs += Math.round((tb.stuck_or_confusion?.totalMs ?? 0) * 0.7);
      slot.topTool = "reasoning";
    }
    if (insights.totals.waitSmellMs > 0) {
      const slot = acc.get("wait_poll")!;
      if (slot.totalMs < insights.totals.waitSmellMs) {
        slot.totalMs = insights.totals.waitSmellMs;
        slot.wastedMs = Math.max(slot.wastedMs, Math.round(insights.totals.waitSmellMs * 0.8));
      }
      slot.topTool = slot.topTool ?? "shell wait";
    }
  }

  const grandTotalMs = Math.max(
    1,
    [...acc.values()].reduce((sum, s) => sum + s.totalMs, 0),
  );

  return ASSEMBLY_STAGE_ORDER.map((meta) => {
    const s = acc.get(meta.id)!;
    const sharePct = Math.round((s.totalMs / grandTotalMs) * 1000) / 10;
    const failPct = s.count > 0 ? Math.round((s.failCount / s.count) * 1000) / 10 : 0;
    const severity: "ok" | "warn" | "hot" =
      (meta.id === "retry_fail" && (sharePct >= 8 || failPct >= 20)) ||
      (meta.id === "wait_poll" && sharePct >= 14) ||
      failPct >= 22 ||
      sharePct >= 34
        ? "hot"
        : failPct >= 8 || (meta.id === "doc_drift" && s.count >= 5) || sharePct >= 22
          ? "warn"
          : "ok";
    return {
      id: meta.id,
      label: meta.label,
      count: s.count,
      totalMs: s.totalMs,
      sharePct,
      p50Ms: s.count > 0 ? Math.round(s.totalMs / s.count) : 0,
      p95Ms: s.p95Ms,
      failCount: s.failCount,
      failPct,
      wastedMs: s.wastedMs,
      topTool: s.topTool,
      topProject: s.topProject,
      severity,
    };
  });
}

export function TokenControlPage() {
  const navigate = useNavigate();
  const primaryEnvId = usePrimaryEnvironmentId();

  const [days, setDays] = useState(3);
  const [subtab, setSubtab] = useState<SubTab>("overview");
  const [rightViz, setRightViz] = useState<RightVizMode>("3d");
  const [expand3d, setExpand3d] = useState(false);

  // Instant <5ms synchronous hydration from hubPeek cache
  const [insights, setInsights] = useState<InsightsReport | null>(() =>
    hubPeek<InsightsReport>("/api/tokens/insights?days=3"),
  );
  const [history, setHistory] = useState<TokenHistoryResponse | null>(
    () =>
      hubPeek<TokenHistoryResponse>("/api/tokens/history") ??
      hubPeek<TokenHistoryResponse>("/api/tokens/history?days=30"),
  );
  const [quotas, setQuotas] = useState<QuotasResponse | null>(() =>
    hubPeek<QuotasResponse>("/api/tokens/quotas"),
  );

  // Trace & hotspot interactive filters
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [catFilter, setCatFilter] = useState<ThoughtCategory | "">("");
  const [stageFilter, setStageFilter] = useState<AssemblyStageId | "">("");
  const [toolFilter, setToolFilter] = useState<string>("");
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [selectedHotspot, setSelectedHotspot] = useState<HotspotNode3D | null>(null);
  const [outliersOnly, setOutliersOnly] = useState(false);
  const [search, setSearch] = useState("");

  // Slide-over session assembly-line inspector drawer
  const [drawerThreadId, setDrawerThreadId] = useState<string | null>(null);
  const [drawerStageFilter, setDrawerStageFilter] = useState<AssemblyStageId | "">("");
  const [drawerData, setDrawerData] = useState<{
    thread: { id: string; title: string; projectTitle: string; model: string | null; updatedAt: string } | null;
    items: TurnItemRecord[];
  } | null>(null);

  const loadAll = useCallback((d: number) => {
    const cachedInsights = hubPeek<InsightsReport>(`/api/tokens/insights?days=${d}`);
    if (cachedInsights) setInsights(cachedInsights);
    void hubGet<InsightsReport>(`/api/tokens/insights?days=${d}`).then(setInsights).catch(() => {});
    void hubGet<TokenHistoryResponse>("/api/tokens/history").then(setHistory).catch(() => {});
    void hubGet<QuotasResponse>("/api/tokens/quotas").then(setQuotas).catch(() => {});
  }, []);

  useEffect(() => {
    loadAll(days);
  }, [days, loadAll]);

  const openDrawer = async (threadId: string) => {
    setDrawerThreadId(threadId);
    setDrawerStageFilter("");
    setDrawerData(null);
    try {
      const res = await hubGet<{
        thread: { id: string; title: string; projectTitle: string; model: string | null; updatedAt: string } | null;
        items: TurnItemRecord[];
      }>(`/api/threads/${encodeURIComponent(threadId)}/timeline?limit=250`);
      setDrawerData(res);
    } catch {
      setDrawerData({ thread: null, items: [] });
    }
  };

  const openNativeThread = (threadId: string) => {
    if (!primaryEnvId) return;
    setDrawerThreadId(null);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: primaryEnvId, threadId },
    });
  };

  const handleSelectHotspot = (node: HotspotNode3D) => {
    if (selectedHotspot?.id === node.id) {
      setSelectedHotspot(null);
      setStageFilter("");
      setToolFilter("");
      return;
    }
    setSelectedHotspot(node);
    setStageFilter(node.stage);
    if (node.id.startsWith("tool:")) {
      setToolFilter(node.label);
    } else {
      setToolFilter("");
    }
  };

  const clearAllTraceFilters = () => {
    setTypeFilter("all");
    setCatFilter("");
    setStageFilter("");
    setToolFilter("");
    setProjectFilter("");
    setSelectedHotspot(null);
    setOutliersOnly(false);
    setSearch("");
  };

  const pools = quotas?.data?.pools ?? [];
  const totalTokens = (history?.byDay ?? []).reduce((a, d) => a + d.totalTokens, 0);
  const totalCached = (history?.byDay ?? []).reduce((a, d) => a + d.cachedTokens, 0);
  const totalInput = (history?.byDay ?? []).reduce((a, d) => a + d.inputTokens + d.cachedTokens, 0);
  const totalReasoning = (history?.byDay ?? []).reduce((a, d) => a + d.reasoningTokens, 0);
  const totalCost = (history?.byDay ?? []).reduce((a, d) => a + d.costUsd, 0);
  const cacheRate = totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;
  const reasPct = totalTokens > 0 ? Math.round((totalReasoning / totalTokens) * 1000) / 10 : 0;
  const cmdFailPct =
    insights && insights.totals.commands > 0
      ? Math.round((insights.totals.failedCommands / insights.totals.commands) * 1000) / 10
      : 0;
  const limitedPools = pools.filter(
    (p) => p.state === "limited" || (typeof p.usedPct === "number" && p.usedPct >= 85),
  );

  // Worst tool peak for Command Fail % KPI card
  const worstTool = useMemo(() => {
    let best: { name: string; failPct: number } | null = null;
    for (const t of insights?.toolStats ?? []) {
      if (t.count < 3) continue;
      const fp = Math.round((t.failedCount / t.count) * 1000) / 10;
      if (!best || fp > best.failPct) best = { name: t.name, failPct: fp };
    }
    return best;
  }, [insights?.toolStats]);

  // Assembly line stages & #1 bottleneck callout
  const assemblyStages = useMemo(() => deriveAssemblyLine(insights), [insights]);

  const topBottleneck = useMemo(() => {
    const scored = [...assemblyStages]
      .filter((s) => s.totalMs > 0 || s.count > 0)
      .sort((a, b) => {
        const aWeight =
          (a.severity === "hot" ? 2.4 : a.severity === "warn" ? 1.4 : 0.7) *
          (a.wastedMs * 1.4 + a.totalMs * 0.45);
        const bWeight =
          (b.severity === "hot" ? 2.4 : b.severity === "warn" ? 1.4 : 0.7) *
          (b.wastedMs * 1.4 + b.totalMs * 0.45);
        return bWeight - aWeight;
      });
    return scored[0] ?? null;
  }, [assemblyStages]);

  const retryWasteMs =
    insights?.retryWasteMs ??
    assemblyStages
      .filter((s) => s.id === "retry_fail" || s.id === "wait_poll")
      .reduce((acc, s) => acc + s.wastedMs, 0);
  const retryWastePct =
    insights?.retryWastePct ??
    (insights && insights.totals.totalDurationMs > 0
      ? Math.round((retryWasteMs / insights.totals.totalDurationMs) * 1000) / 10
      : 0);

  const timeline = insights?.timeline ?? [];
  const tLabels = timeline.map((b) =>
    b.bucket.length > 10 ? `${b.bucket.slice(5, 10)} ${b.bucket.slice(11)}h` : b.bucket,
  );
  const failSeries = [
    { name: "Command fail %", color: "#dc2626", values: timeline.map((b) => b.failRatePct) },
    {
      name: "Thought friction %",
      color: "#d97706",
      values: timeline.map((b) =>
        b.thoughts > 0 ? Math.round((b.frictionThoughts / b.thoughts) * 1000) / 10 : 0,
      ),
    },
  ];

  const loopByCmd = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of insights?.repeatedLoops ?? []) {
      const fam = l.command.split(" ").slice(0, 2).join(" ");
      map.set(fam, (map.get(fam) ?? 0) + l.count);
    }
    return map;
  }, [insights?.repeatedLoops]);

  const modelRows = useMemo(() => {
    const merged = new Map<
      string,
      { model: string; cmds: number; failWeighted: number; costUsd: number; tokens: number; hasReliability: boolean }
    >();
    if (insights?.modelReliability && insights.modelReliability.length > 0) {
      for (const m of insights.modelReliability) {
        const key = m.model.toLowerCase();
        const prev = merged.get(key);
        if (prev) {
          prev.cmds += m.commands;
          prev.failWeighted += m.attemptFailPct * m.commands;
          prev.costUsd += m.costUsd;
          prev.tokens += m.totalTokens;
        } else {
          merged.set(key, {
            model: m.model,
            cmds: m.commands,
            failWeighted: m.attemptFailPct * m.commands,
            costUsd: m.costUsd,
            tokens: m.totalTokens,
            hasReliability: true,
          });
        }
      }
      return [...merged.values()]
        .sort((a, b) => b.costUsd - a.costUsd || b.cmds - a.cmds)
        .slice(0, 5)
        .map((m) => ({
          key: m.model,
          model: m.model,
          cmds: fmtCompact(m.cmds),
          attemptPct: m.cmds > 0 ? Math.round((m.failWeighted / m.cmds) * 10) / 10 : 0,
          costUsd: m.costUsd,
          tokens: m.tokens,
          hasReliability: m.hasReliability,
        }));
    }
    return (history?.byModel ?? []).slice(0, 5).map((m) => ({
      key: `${m.provider}-${m.model}`,
      model: m.model,
      cmds: fmtCompact(m.totalTokens),
      attemptPct: null as number | null,
      costUsd: m.costUsd,
      tokens: m.totalTokens,
      hasReliability: false,
    }));
  }, [insights?.modelReliability, history?.byModel]);

  const hasModelReliability = Boolean(
    insights?.modelReliability && insights.modelReliability.length > 0,
  );

  // Filter trace rows by all active criteria (stage, tool, project, type, category, outliers, search)
  const traceRows = useMemo(() => {
    let rows = insights?.recentItems ?? [];
    if (typeFilter !== "all") rows = rows.filter((r) => r.type === typeFilter);
    if (catFilter) rows = rows.filter((r) => r.thoughtCategories.includes(catFilter));
    if (stageFilter) rows = rows.filter((r) => classifyItemStage(r) === stageFilter);
    if (toolFilter) {
      const tf = toolFilter.toLowerCase();
      rows = rows.filter(
        (r) =>
          (r.toolName ?? "").toLowerCase().includes(tf) ||
          (r.input ?? "").toLowerCase().includes(tf) ||
          (r.title ?? "").toLowerCase().includes(tf),
      );
    }
    if (projectFilter) {
      const pf = projectFilter.toLowerCase();
      rows = rows.filter((r) => r.projectTitle.toLowerCase() === pf);
    }
    if (outliersOnly) rows = rows.filter((r) => r.outlierFlags.length > 0);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      rows = rows.filter(
        (r) =>
          (r.text ?? "").toLowerCase().includes(q) ||
          (r.input ?? "").toLowerCase().includes(q) ||
          r.threadTitle.toLowerCase().includes(q) ||
          r.projectTitle.toLowerCase().includes(q) ||
          (r.toolName ?? "").toLowerCase().includes(q),
      );
    }
    return rows;
  }, [
    insights?.recentItems,
    typeFilter,
    catFilter,
    stageFilter,
    toolFilter,
    projectFilter,
    outliersOnly,
    search,
  ]);

  const maxTraceMs = Math.max(...traceRows.slice(0, 75).map((r) => r.durationMs), 1000);
  const hasActiveFilters = Boolean(
    stageFilter || toolFilter || projectFilter || catFilter || selectedHotspot || outliersOnly || typeFilter !== "all" || search.trim(),
  );

  // Drawer waterfall timeline calculations
  const drawerTimeline = useMemo(() => {
    const items = drawerData?.items ?? [];
    if (items.length === 0) {
      return {
        steps: [] as Array<{
          item: TurnItemRecord;
          stage: AssemblyStageId;
          offsetPct: number;
          widthPct: number;
        }>,
        totalMs: 0,
        failedCount: 0,
        stageCounts: new Map<AssemblyStageId, { count: number; ms: number }>(),
      };
    }

    const stageCounts = new Map<AssemblyStageId, { count: number; ms: number }>();
    let totalMs = 0;
    let failedCount = 0;

    const times = items.map((it) => {
      const t = it.startedAt ? Date.parse(it.startedAt) : Date.parse(it.updatedAt);
      return Number.isFinite(t) ? t : 0;
    });
    const minT = Math.min(...times.filter((t) => t > 0), 0);
    const maxEnd = Math.max(
      ...items.map((it, i) => (times[i] ?? 0) + Math.max(it.durationMs, 0)),
      minT + 1000,
    );
    const spanMs = Math.max(1000, maxEnd - minT);

    let runningMs = 0;
    const sumDurs = Math.max(1000, items.reduce((a, it) => a + Math.max(it.durationMs, 100), 0));
    const useClockSpan = minT > 0 && spanMs < 86_400_000 * 2;

    const steps = items.map((item, idx) => {
      const stage = classifyItemStage(item);
      const isFail = item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0);
      if (isFail) failedCount++;
      totalMs += Math.max(0, item.durationMs);

      const prev = stageCounts.get(stage) ?? { count: 0, ms: 0 };
      stageCounts.set(stage, { count: prev.count + 1, ms: prev.ms + Math.max(0, item.durationMs) });

      let offsetPct = 0;
      let widthPct = 4;
      if (useClockSpan && times[idx]! >= minT) {
        offsetPct = Math.min(96, Math.max(0, ((times[idx]! - minT) / spanMs) * 100));
        widthPct = Math.min(100 - offsetPct, Math.max(2.5, (Math.max(item.durationMs, 80) / spanMs) * 100));
      } else {
        offsetPct = Math.min(96, (runningMs / sumDurs) * 100);
        widthPct = Math.min(100 - offsetPct, Math.max(2.5, (Math.max(item.durationMs, 100) / sumDurs) * 100));
      }
      runningMs += Math.max(item.durationMs, 100);

      return { item, stage, offsetPct, widthPct };
    });

    return { steps, totalMs, failedCount, stageCounts };
  }, [drawerData?.items]);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ insights, history, quotas }, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `token-control-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const projectBudgets = insights?.projectBudgets ?? [];
  const activePools = pools.filter((p) => typeof p.usedPct === "number");

  return (
    <HubPage
      title="Token Control"
      subtitle="Models & Thought Observability"
      headerCenter={
        <HubSegmented
          value={subtab}
          onChange={setSubtab}
          options={[
            { value: "overview", label: "Overview" },
            { value: "quotas", label: "Models & Quotas" },
            { value: "tools", label: "Tool Trajectories" },
            { value: "thoughts", label: "Thought Classifier" },
          ]}
        />
      }
      headerRight={
        <>
          <HubDateRangePill days={days} />
          <HubSegmented
            value={days}
            onChange={setDays}
            options={[
              { value: 1, label: "24h" },
              { value: 3, label: "3d" },
              { value: 7, label: "7d" },
              { value: 14, label: "14d" },
            ]}
          />
          <HubButton onClick={exportJson}>Export Reports</HubButton>
        </>
      }
      statusLeft={
        insights
          ? `${insights.threadsScanned} threads scanned · ${fmtCompact(insights.itemsScanned)} items · ${insights.repeatedLoops.length} repeat loops · ${insights.phraseOutliers.length} outlier phrases`
          : "Loading session telemetry…"
      }
      statusRight={`Detroit: ${fmtDetroit(insights?.generatedAt ?? new Date().toISOString())}`}
    >
      {/* Row 1: 5 KPI Cards */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-5">
        <HubKpiCard
          label="Token Burn"
          value={fmtCompact(totalTokens)}
          unit="Tokens"
          right={
            <HubSparkline
              values={(history?.byDay ?? []).slice(-14).map((d) => d.totalTokens)}
              color="#2563eb"
              width={54}
              height={16}
            />
          }
          sub={
            retryWasteMs > 0
              ? `$${fmtCompact(totalCost)} (30d) · ${fmtMs(retryWasteMs)} waste`
              : `$${fmtCompact(totalCost)} (30d) · ${(history?.byModel ?? []).length} models`
          }
        />
        <HubKpiCard
          label={`Command Fail % (${days}d)`}
          value={`${cmdFailPct}%`}
          unit="attempt"
          tone={cmdFailPct > 10 ? "err" : cmdFailPct >= 5 ? "warn" : "default"}
          onClick={() => {
            setTypeFilter("command_execution");
            setStageFilter("retry_fail");
          }}
          sub={
            insights
              ? `${insights.totals.failedCommands} / ${fmtCompact(insights.totals.commands)} cmds failed`
              : "Scanning…"
          }
        />
        <HubKpiCard
          label="Thought & Loop Analysis"
          value={insights ? fmtCompact(insights.totals.thoughts) : "…"}
          unit="Thoughts"
          onClick={() => setSubtab(subtab === "thoughts" ? "overview" : "thoughts")}
          sub={
            insights
              ? `${insights.phraseOutliers.length} outliers · ${insights.repeatedLoops.length} repeat loops`
              : "Classifying…"
          }
        />
        <HubKpiCard
          label="Cache & Efficiency"
          value={`${cacheRate}%`}
          unit="hit rate"
          sub={`${fmtCompact(totalCached)} cached · ${reasPct}% reasoning`}
        />
        <HubKpiCard
          label="Active Limits & Pools"
          value={`${limitedPools.length} / ${pools.length}`}
          unit="limited"
          tone={limitedPools.length > 0 ? "warn" : "default"}
          right={limitedPools.length > 0 ? <HubBadge tone="warn">Watch</HubBadge> : undefined}
          onClick={() => setSubtab(subtab === "quotas" ? "overview" : "quotas")}
          sub={
            insights
              ? `${fmtMs(insights.totals.waitSmellMs)} waits · ${insights.totals.compactions} compactions`
              : "Checking pools…"
          }
        />
      </div>

      {/* Assembly-Line Bottleneck Strip (Immediate Hotspots) */}
      <section className="flex flex-col gap-1.5 rounded-xl border border-border/85 bg-card px-3 py-2 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-[12.5px] font-semibold tracking-tight text-foreground">
              Agent Assembly Line
            </h2>
            {topBottleneck ? (
              <span className="truncate text-[11px] text-muted-foreground">
                Top drag:{" "}
                <span
                  className={`font-semibold ${
                    topBottleneck.severity === "hot"
                      ? "text-destructive"
                      : topBottleneck.severity === "warn"
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-foreground"
                  }`}
                >
                  {topBottleneck.label}
                </span>{" "}
                ({fmtMs(topBottleneck.totalMs)} · {topBottleneck.failPct}% fail
                {topBottleneck.topTool ? ` · ${topBottleneck.topTool}` : ""})
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[10.5px]">
            {stageFilter ? (
              <button
                type="button"
                onClick={() => {
                  setStageFilter("");
                  setSelectedHotspot(null);
                }}
                className="font-medium text-orange-600 hover:underline dark:text-orange-400"
              >
                Clear stage filter
              </button>
            ) : (
              <span className="text-muted-foreground">Click stage to filter 3D map &amp; traces</span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-7">
          {assemblyStages.map((stage) => {
            const active = stageFilter === stage.id;
            const isHot = stage.severity === "hot";
            const isWarn = stage.severity === "warn";
            const shortStageLabel: Record<AssemblyStageId, string> = {
              context_read: "Read",
              reasoning: "Reasoning",
              doc_drift: "Doc Drift",
              edit_patch: "Edit",
              build_shell: "Build & Shell",
              wait_poll: "Wait & Poll",
              retry_fail: "Retry & Fail",
            };

            const borderTone = active
              ? "border-orange-500 bg-orange-500/12 ring-1 ring-orange-500/40"
              : isHot
                ? "border-red-500/45 bg-red-500/8 hover:border-red-500/75"
                : isWarn
                  ? "border-amber-500/40 bg-amber-500/8 hover:border-amber-500/70"
                  : "border-border/75 bg-muted/30 hover:border-foreground/30";

            const pctColor = isHot
              ? "text-red-600 dark:text-red-400"
              : isWarn
                ? "text-amber-600 dark:text-amber-400"
                : "text-foreground";

            const barFill = isHot
              ? "bg-red-500"
              : isWarn
                ? "bg-amber-500"
                : "bg-blue-500/75";

            return (
              <button
                key={stage.id}
                type="button"
                onClick={() => {
                  const next = active ? "" : stage.id;
                  setStageFilter(next);
                  if (!next) setSelectedHotspot(null);
                }}
                title={`${stage.label}: ${fmtMs(stage.totalMs)} (${stage.sharePct}% wall time) · ${stage.failPct}% fail · ${stage.count} steps`}
                className={`flex min-w-0 flex-col gap-1 rounded-lg border px-2 py-1 text-left transition-colors ${borderTone}`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-[11px] font-semibold text-foreground">
                    {shortStageLabel[stage.id] ?? stage.label}
                  </span>
                  <span className={`shrink-0 text-[10.5px] font-bold tabular-nums ${pctColor}`}>
                    {stage.sharePct}%
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1 text-[10px] tabular-nums text-muted-foreground">
                  <span className="truncate font-medium text-foreground/85">{fmtMs(stage.totalMs)}</span>
                  <span
                    className={
                      stage.failPct >= 15
                        ? "font-semibold text-red-600 dark:text-red-400"
                        : stage.failPct >= 5
                          ? "font-medium text-amber-600 dark:text-amber-400"
                          : ""
                    }
                  >
                    {stage.failPct > 0 ? `${stage.failPct}% fail` : `${stage.count} ops`}
                  </span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${barFill}`}
                    style={{ width: `${Math.max(6, Math.min(100, stage.sharePct * 2.2))}%` }}
                  />
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Full-Width Expanded 3D Assembly-Line Hotspot Map (when toggled) */}
      {expand3d ? (
        <HubPanel
          title="3D Assembly-Line Hotspot Map — Expanded View"
          subtitle="Orbit 360° across Stage (X), Latency / Wall Drag (Y), and Failure & Loop Heat (Z)"
          right={
            <div className="flex items-center gap-1.5">
              {selectedHotspot?.sampleThreadId ? (
                <HubButton
                  variant="primary"
                  onClick={() => void openDrawer(selectedHotspot.sampleThreadId!)}
                >
                  Inspect Culprit Thread
                </HubButton>
              ) : null}
              <HubButton onClick={() => setExpand3d(false)}>Collapse 3D</HubButton>
            </div>
          }
        >
          <HubHotspotMap3D
            hotspots={insights?.hotspots3d}
            assemblyLine={assemblyStages}
            toolStats={insights?.toolStats}
            thoughtBreakdown={insights?.thoughtBreakdown}
            repeatedLoops={insights?.repeatedLoops}
            activeStage={stageFilter}
            selectedNodeId={selectedHotspot?.id ?? null}
            expanded
            height={390}
            onSelectStage={(st) => {
              setStageFilter(st);
              if (!st) setSelectedHotspot(null);
            }}
            onSelectNode={handleSelectHotspot}
            onInspectThread={(tid) => void openDrawer(tid)}
          />
          {selectedHotspot ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/45 px-3 py-2 text-[11.5px]">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <HubBadge
                  tone={
                    selectedHotspot.severity === "hot"
                      ? "err"
                      : selectedHotspot.severity === "warn"
                        ? "warn"
                        : "info"
                  }
                >
                  {selectedHotspot.stageLabel}
                </HubBadge>
                <span className="font-semibold text-foreground">{selectedHotspot.label}</span>
                <span className="text-muted-foreground">
                  {selectedHotspot.project} · {fmtCompact(selectedHotspot.calls)} calls ·{" "}
                  {selectedHotspot.failPct}% fail · {selectedHotspot.loops}x loops · P95{" "}
                  {fmtMs(selectedHotspot.p95Ms)} · Wasted {fmtMs(selectedHotspot.wastedMs)}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {selectedHotspot.sampleThreadId ? (
                  <button
                    type="button"
                    onClick={() => void openDrawer(selectedHotspot.sampleThreadId!)}
                    className="font-semibold text-orange-600 hover:underline dark:text-orange-400"
                  >
                    Inspect thread
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedHotspot(null);
                    setStageFilter("");
                    setToolFilter("");
                  }}
                  className="text-muted-foreground hover:text-foreground"
                >
                  Clear
                </button>
              </div>
            </div>
          ) : null}
        </HubPanel>
      ) : null}

      {/* Row 2: 3-Panel Grid */}
      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-12">
        {/* Left: Model Fail % & Token Burn */}
        <HubPanel
          title={`Model Fail % & Token Burn (${days}d)`}
          subtitle="Command failure spikes & model attempt reliability"
          className="xl:col-span-4"
        >
          <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-red-600" /> Command fail %
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-amber-600" /> Thought friction %
            </span>
          </div>
          <HubMultiLineChart
            labels={tLabels}
            series={failSeries}
            height={162}
            compact
            formatY={(v) => `${v.toFixed(0)}%`}
            calloutVariant="spike"
            calloutTitle="FAIL SPIKE"
            calloutActionLabel="Inspect Errors"
            onCalloutAction={() => {
              setTypeFilter("command_execution");
              setStageFilter("retry_fail");
              setOutliersOnly(true);
            }}
          />
          <div className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-[11px]">
              <colgroup>
                <col className="w-[34%]" />
                <col className="w-[14%]" />
                <col className="w-[17%]" />
                <col className="w-[16%]" />
                <col className="w-[19%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="py-1.5 pr-1 font-semibold">Model</th>
                  <th className="px-1 py-1.5 text-right font-semibold">
                    {hasModelReliability ? "Cmds" : "Tokens"}
                  </th>
                  <th className="px-1 py-1.5 text-right font-semibold">Attempt</th>
                  <th className="px-1 py-1.5 text-right font-semibold">Est. $</th>
                  <th className="py-1.5 pl-1 text-right font-semibold">Trend</th>
                </tr>
              </thead>
              <tbody>
                {modelRows.map((m, idx) => {
                  const failCls =
                    m.attemptPct !== null && m.attemptPct >= 15
                      ? "font-semibold text-red-600 dark:text-red-400"
                      : m.attemptPct !== null && m.attemptPct >= 6
                        ? "font-medium text-amber-600 dark:text-amber-400"
                        : "text-muted-foreground";
                  return (
                    <tr key={m.key} className="border-b border-border/60 last:border-0">
                      <td className="truncate py-1.5 pr-1 font-medium text-foreground" title={m.model}>
                        {m.model}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{m.cmds}</td>
                      <td className={`whitespace-nowrap px-1 py-1.5 text-right tabular-nums ${failCls}`}>
                        {m.attemptPct !== null ? `${m.attemptPct}%` : "—"}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        ${fmtCompact(m.costUsd)}
                      </td>
                      <td className="py-1.5 pl-1 text-right">
                        <div className="inline-flex justify-end">
                          <HubSparkline
                            values={(history?.byDay ?? []).slice(-10).map((d) => d.totalTokens)}
                            color={SERIES_COLORS[idx % SERIES_COLORS.length] ?? "#2563eb"}
                            width={46}
                            height={15}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {modelRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-4 text-center text-muted-foreground">
                      No model spend recorded yet
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </HubPanel>

        {/* Middle: Per-Tool Reliability & Repeat-Loop Detector */}
        <HubPanel
          title="Per-Tool Reliability & Repeat-Loop Detector"
          subtitle="Ranked by total wall time · click row to filter traces"
          right={
            toolFilter ? (
              <button
                type="button"
                onClick={() => setToolFilter("")}
                className="text-[11.5px] font-medium text-orange-600 hover:underline dark:text-orange-400"
              >
                Clear tool
              </button>
            ) : null
          }
          footer={
            insights
              ? `Avg command fail: ${cmdFailPct}% · ${insights.repeatedLoops.length} repeat loops · ${fmtMs(insights.totals.waitSmellMs)} in shell waits`
              : undefined
          }
          className="xl:col-span-4"
        >
          <div className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-[10.5px]">
              <colgroup>
                <col className="w-[31%]" />
                <col className="w-[12%]" />
                <col className="w-[16%]" />
                <col className="w-[13%]" />
                <col className="w-[14%]" />
                <col className="w-[14%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="py-1.5 pr-1 font-semibold">Tool Name</th>
                  <th className="px-0.5 py-1.5 text-right font-semibold">Calls</th>
                  <th className="px-0.5 py-1.5 text-right font-semibold">Fail %</th>
                  <th className="px-0.5 py-1.5 text-right font-semibold">Loops</th>
                  <th className="px-0.5 py-1.5 text-right font-semibold">P95</th>
                  <th className="py-1.5 pl-0.5 text-right font-semibold">Total</th>
                </tr>
              </thead>
              <tbody>
                {(insights?.toolStats ?? []).slice(0, 9).map((t) => {
                  const fp = t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
                  const loops = loopByCmd.get(t.name) ?? 0;
                  const isSelected = toolFilter === t.name;
                  const failCell =
                    fp >= 15
                      ? "bg-red-500/15 font-semibold text-red-700 dark:text-red-300"
                      : fp >= 5
                        ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                        : "";
                  return (
                    <tr
                      key={t.name}
                      onClick={() => setToolFilter(isSelected ? "" : t.name)}
                      className={`cursor-pointer border-b border-border/60 last:border-0 transition-colors ${
                        isSelected ? "bg-orange-500/12" : "hover:bg-muted/40"
                      }`}
                    >
                      <td className="truncate py-2 pr-1 font-mono text-[10.5px] font-medium" title={t.name}>
                        {t.name}
                      </td>
                      <td className="whitespace-nowrap px-0.5 py-2 text-right tabular-nums">
                        {fmtCompact(t.count)}
                      </td>
                      <td className={`whitespace-nowrap rounded px-1 py-2 text-right tabular-nums ${failCell}`}>
                        {fp}%
                      </td>
                      <td className="whitespace-nowrap px-0.5 py-2 text-right tabular-nums">
                        {loops > 0 ? (
                          <HubBadge tone={loops >= 10 ? "err" : "warn"}>{loops}x</HubBadge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-0.5 py-2 text-right tabular-nums">
                        {fmtMs(t.p95Ms)}
                      </td>
                      <td className="whitespace-nowrap py-2 pl-0.5 text-right tabular-nums font-medium">
                        {fmtMs(t.totalMs)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </HubPanel>

        {/* Right: 3D Assembly-Line Hotspot Map + Ranked Patterns + Per-Project & Plan Pools */}
        <HubPanel
          title={rightViz === "3d" ? "3D Assembly-Line Hotspot Map" : "Thought Classification Clusters"}
          subtitle={
            rightViz === "3d"
              ? "Stage × Latency × Fail Heat · click sphere to filter"
              : "Click any cluster to filter traces below"
          }
          right={
            <div className="flex items-center gap-1">
              <div className="inline-flex items-center rounded-md border border-border/80 bg-muted/55 p-0.5 text-[10.5px]">
                <button
                  type="button"
                  onClick={() => setRightViz("3d")}
                  className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                    rightViz === "3d"
                      ? "bg-card text-foreground shadow-[0_1px_1px_rgba(0,0,0,0.06)]"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  3D Map
                </button>
                <button
                  type="button"
                  onClick={() => setRightViz("2d")}
                  className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                    rightViz === "2d"
                      ? "bg-card text-foreground shadow-[0_1px_1px_rgba(0,0,0,0.06)]"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  2D Cluster
                </button>
              </div>
              {rightViz === "3d" ? (
                <button
                  type="button"
                  onClick={() => setExpand3d((e) => !e)}
                  className="rounded-md border border-border/80 bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-foreground hover:bg-muted/70"
                >
                  {expand3d ? "Collapse" : "Expand 3D"}
                </button>
              ) : null}
            </div>
          }
          className="xl:col-span-4"
        >
          {rightViz === "3d" && !expand3d ? (
            <HubHotspotMap3D
              hotspots={insights?.hotspots3d}
              assemblyLine={assemblyStages}
              toolStats={insights?.toolStats}
              thoughtBreakdown={insights?.thoughtBreakdown}
              repeatedLoops={insights?.repeatedLoops}
              activeStage={stageFilter}
              selectedNodeId={selectedHotspot?.id ?? null}
              height={216}
              onSelectStage={(st) => {
                setStageFilter(st);
                if (!st) setSelectedHotspot(null);
              }}
              onSelectNode={handleSelectHotspot}
              onInspectThread={(tid) => void openDrawer(tid)}
            />
          ) : rightViz === "2d" && insights ? (
            <HubThoughtScatter
              breakdown={insights.thoughtBreakdown}
              activeCategory={catFilter}
              onSelectCategory={(c) => {
                setCatFilter(c);
                setTypeFilter(c ? "reasoning" : "all");
              }}
            />
          ) : (
            <div className="rounded-lg bg-muted/35 px-3 py-4 text-center text-[11.5px] text-muted-foreground">
              3D Hotspot Map is expanded above.{" "}
              <button
                type="button"
                onClick={() => setExpand3d(false)}
                className="font-medium text-orange-600 hover:underline dark:text-orange-400"
              >
                Dock here
              </button>
            </div>
          )}

          {selectedHotspot && !expand3d ? (
            <div className="flex items-center justify-between gap-2 rounded-md bg-muted/45 px-2 py-1 text-[11px]">
              <span className="truncate text-foreground">
                <span className="font-semibold">{selectedHotspot.label}</span>{" "}
                <span className="text-muted-foreground">({selectedHotspot.stageLabel})</span>
              </span>
              <div className="flex shrink-0 items-center gap-2">
                {selectedHotspot.sampleThreadId ? (
                  <button
                    type="button"
                    onClick={() => void openDrawer(selectedHotspot.sampleThreadId!)}
                    className="font-semibold text-orange-600 hover:underline dark:text-orange-400"
                  >
                    Inspect
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedHotspot(null);
                    setStageFilter("");
                    setToolFilter("");
                  }}
                  className="text-muted-foreground hover:text-foreground"
                >
                  Clear
                </button>
              </div>
            </div>
          ) : null}

          <div className="text-[11.5px] font-semibold text-foreground">Ranked auto-classified patterns</div>
          <div className="flex flex-col gap-1.5">
            {(insights?.leads ?? []).slice(0, 3).map((l) => {
              const maxOcc = Math.max(...(insights?.leads ?? []).map((x) => x.occurrences), 1);
              const pct = Math.max(10, Math.round((l.occurrences / maxOcc) * 100));
              const sampleTid = l.sampleThreadIds[0];
              return (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => {
                    if (sampleTid) void openDrawer(sampleTid);
                    else setSearch(l.title.split(" ").slice(0, 2).join(" "));
                  }}
                  className="grid grid-cols-[minmax(0,1fr)_52px_34px] items-center gap-2 rounded px-1 py-0.5 text-left text-[11.5px] hover:bg-muted/40"
                >
                  <span className="truncate text-foreground" title={l.evidence}>
                    {l.title}
                  </span>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full ${
                        l.severity === "high"
                          ? "bg-red-500/85"
                          : l.severity === "medium"
                            ? "bg-amber-500/85"
                            : "bg-slate-500/80 dark:bg-slate-400"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="text-right tabular-nums text-muted-foreground">{l.occurrences}x</span>
                </button>
              );
            })}
          </div>

          {/* Per-Project & Plan Pool Limits */}
          {activePools.length > 0 || projectBudgets.length > 0 ? (
            <div className="mt-0.5 border-t border-border/70 pt-2">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold text-foreground">
                  Per-Project &amp; Plan Pool Limits
                </span>
                {projectFilter ? (
                  <button
                    type="button"
                    onClick={() => setProjectFilter("")}
                    className="text-[11px] font-medium text-orange-600 hover:underline dark:text-orange-400"
                  >
                    All projects
                  </button>
                ) : null}
              </div>
              <div className="flex flex-col gap-1.5">
                {activePools.slice(0, 3).map((p) => (
                  <HubQuotaSegments
                    key={p.id}
                    label={p.name.split("(")[0]!.trim()}
                    valueLabel={`${Math.round(p.usedPct ?? 0)}%`}
                    pct={p.usedPct ?? 0}
                  />
                ))}
                {projectBudgets.slice(0, 3).map((pb) => {
                  const selected = projectFilter === pb.projectTitle;
                  const statusLabel =
                    pb.status === "hot" ? "Hot" : pb.status === "watch" ? "Watch" : "OK";
                  const pct = Math.min(100, Math.max(8, Math.round(pb.sharePct)));
                  return (
                    <button
                      key={pb.projectId ?? pb.projectTitle}
                      type="button"
                      onClick={() => setProjectFilter(selected ? "" : pb.projectTitle)}
                      title={`${pb.projectTitle}: ${fmtMs(pb.totalMs)} total · ${fmtMs(pb.wastedMs)} wasted · ${pb.failPct}% fail · ${pb.loops} loops`}
                      className={`w-full rounded px-1 py-0.5 text-left transition-colors ${
                        selected ? "bg-orange-500/12" : "hover:bg-muted/40"
                      }`}
                    >
                      <HubQuotaSegments
                        label={pb.projectTitle}
                        valueLabel={fmtMs(pb.totalMs)}
                        pct={pb.status === "hot" ? Math.max(90, pct) : pb.status === "watch" ? Math.max(72, pct) : pct}
                        status={statusLabel}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </HubPanel>
      </div>

      {/* Subtab Deep-Dive Panels */}
      {subtab === "quotas" && (projectBudgets.length > 0 || pools.length > 0) ? (
        <HubPanel
          title="Per-Project Budgets & Plan Quotas"
          subtitle="Wall time, retry waste, failure rate, and repeat loops per workspace project"
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                  <th className="px-2 py-1.5 font-semibold">Project</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Threads</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Wall Time</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Wasted</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Fail %</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Loops</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Share</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {projectBudgets.map((pb) => (
                  <tr
                    key={pb.projectId ?? pb.projectTitle}
                    onClick={() => setProjectFilter(projectFilter === pb.projectTitle ? "" : pb.projectTitle)}
                    className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/35"
                  >
                    <td className="px-2 py-2 font-semibold text-foreground">{pb.projectTitle}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{pb.threads}</td>
                    <td className="px-2 py-2 text-right tabular-nums font-medium">{fmtMs(pb.totalMs)}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-amber-600 dark:text-amber-400">
                      {fmtMs(pb.wastedMs)}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">{pb.failPct}%</td>
                    <td className="px-2 py-2 text-right tabular-nums">{pb.loops}x</td>
                    <td className="px-2 py-2 text-right tabular-nums">{pb.sharePct}%</td>
                    <td className="px-2 py-2 text-right">
                      <HubBadge
                        tone={pb.status === "hot" ? "err" : pb.status === "watch" ? "warn" : "ok"}
                      >
                        {pb.status === "hot" ? "Hot" : pb.status === "watch" ? "Watch" : "OK"}
                      </HubBadge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HubPanel>
      ) : null}

      {subtab === "tools" && insights && insights.repeatedLoops.length > 0 ? (
        <HubPanel
          title="Detected Repeat-Loop Culprits"
          subtitle="Commands executed repeatedly inside the same thread — click to inspect the thread timeline"
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                  <th className="px-2 py-1.5 font-semibold">Repeated Command</th>
                  <th className="px-2 py-1.5 font-semibold">Project · Thread</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Repeats</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Total Time</th>
                </tr>
              </thead>
              <tbody>
                {insights.repeatedLoops.slice(0, 15).map((l, idx) => (
                  <tr
                    key={`${l.threadId}-${idx}`}
                    onClick={() => void openDrawer(l.threadId)}
                    className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/35"
                  >
                    <td className="max-w-md truncate px-2 py-2 font-mono text-[11px] font-medium text-foreground">
                      {l.command}
                    </td>
                    <td className="max-w-xs truncate px-2 py-2 text-muted-foreground">
                      <span className="font-medium text-foreground">{l.projectTitle}</span> · {l.threadTitle}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">
                      <HubBadge tone={l.count >= 8 ? "err" : "warn"}>{l.count}x</HubBadge>
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums font-medium">{fmtMs(l.totalMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HubPanel>
      ) : null}

      {subtab === "thoughts" && insights && insights.phraseOutliers.length > 0 ? (
        <HubPanel
          title="Recurring Outlier Thought Phrases"
          subtitle="Multi-thread friction phrases extracted from reasoning blocks for docs and agent optimization"
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                  <th className="px-2 py-1.5 font-semibold">Outlier Phrase</th>
                  <th className="px-2 py-1.5 font-semibold">Category</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Count</th>
                  <th className="px-2 py-1.5 text-right font-semibold">Threads</th>
                  <th className="px-2 py-1.5 font-semibold">Sample Thought</th>
                </tr>
              </thead>
              <tbody>
                {insights.phraseOutliers.slice(0, 20).map((p) => {
                  const meta = THOUGHT_META[p.category];
                  return (
                    <tr
                      key={p.phrase}
                      onClick={() => void openDrawer(p.sampleThreadId)}
                      className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/35"
                    >
                      <td className="px-2 py-2 font-mono font-semibold text-foreground">{p.phrase}</td>
                      <td className="px-2 py-2">
                        <HubBadge tone={meta.tone}>{meta.label}</HubBadge>
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums">{p.count}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{p.threadCount}</td>
                      <td className="max-w-md truncate px-2 py-2 text-muted-foreground">{p.sampleThought}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </HubPanel>
      ) : null}

      {/* Bottom: Agent Trajectories, Thoughts & Command Traces */}
      <HubPanel
        title="Agent Trajectories, Thoughts & Command Traces"
        subtitle={`Showing ${Math.min(60, traceRows.length)} of ${traceRows.length} matching traces · click any row to inspect the session assembly line`}
        right={
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter thoughts, commands, tools…"
              className="w-48 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground"
            />
            <HubSegmented
              value={typeFilter}
              onChange={(v) => {
                setTypeFilter(v);
                if (v !== "reasoning") setCatFilter("");
              }}
              options={[
                { value: "all", label: "All" },
                { value: "reasoning", label: "Thoughts" },
                { value: "command_execution", label: "Commands" },
                { value: "dynamic_tool", label: "Tools" },
                { value: "error", label: "Errors" },
              ]}
            />
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={outliersOnly}
                onChange={(e) => setOutliersOnly(e.target.checked)}
              />
              <span>Outliers only</span>
            </label>
          </div>
        }
      >
        {hasActiveFilters ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-muted-foreground">Filters:</span>
            {stageFilter ? (
              <button
                type="button"
                onClick={() => {
                  setStageFilter("");
                  setSelectedHotspot(null);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-orange-500/35 bg-orange-500/12 px-2 py-0.5 font-medium text-orange-700 dark:text-orange-300"
              >
                <span>Stage: {STAGE_META[stageFilter].label}</span>
                <span>×</span>
              </button>
            ) : null}
            {toolFilter ? (
              <button
                type="button"
                onClick={() => setToolFilter("")}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/70 px-2 py-0.5 font-mono text-[10.5px] font-medium text-foreground"
              >
                <span>Tool: {toolFilter}</span>
                <span>×</span>
              </button>
            ) : null}
            {projectFilter ? (
              <button
                type="button"
                onClick={() => setProjectFilter("")}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/70 px-2 py-0.5 font-medium text-foreground"
              >
                <span>Project: {projectFilter}</span>
                <span>×</span>
              </button>
            ) : null}
            {catFilter ? (
              <button
                type="button"
                onClick={() => setCatFilter("")}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/70 px-2 py-0.5 font-medium text-foreground"
              >
                <span>Class: {THOUGHT_META[catFilter].label}</span>
                <span>×</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={clearAllTraceFilters}
              className="ml-1 font-medium text-muted-foreground hover:text-foreground hover:underline"
            >
              Clear all
            </button>
          </div>
        ) : null}

        <div className="overflow-x-auto">
          <table className="w-full table-fixed border-collapse text-[11.5px]">
            <colgroup>
              <col className="w-[8%]" />
              <col className="w-[15%]" />
              <col className="w-[6%]" />
              <col className="w-[14%]" />
              <col className="w-[23%]" />
              <col className="w-[20%]" />
              <col className="w-[7%]" />
              <col className="w-[7%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
                <th className="px-1.5 py-2 font-semibold">Time</th>
                <th className="px-1.5 py-2 font-semibold">Project · Thread</th>
                <th className="px-1.5 py-2 font-semibold">Load</th>
                <th className="px-1.5 py-2 font-semibold">Stage / Class</th>
                <th className="px-1.5 py-2 font-semibold">Classified Thought / Pattern Summary</th>
                <th className="px-1.5 py-2 font-semibold">Tool / Command Executed</th>
                <th className="px-1.5 py-2 text-right font-semibold">Duration</th>
                <th className="px-1.5 py-2 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {traceRows.slice(0, 60).map((r) => {
                const cat = r.thoughtCategories[0];
                const meta = cat ? THOUGHT_META[cat] : null;
                const stage = classifyItemStage(r);
                const stMeta = STAGE_META[stage];
                const isFail = r.status === "failed" || (r.exitCode !== null && r.exitCode !== 0);
                const durPct = Math.min(100, Math.max(6, Math.round((r.durationMs / maxTraceMs) * 100)));
                const barCol =
                  r.durationMs >= 30_000
                    ? "bg-red-500"
                    : r.durationMs >= 8_000
                      ? "bg-amber-500"
                      : "bg-blue-500";
                const thoughtText = r.text ?? r.failureMessage ?? r.title ?? "—";
                const cmdText =
                  r.type === "command_execution"
                    ? r.input ?? "—"
                    : r.type === "dynamic_tool"
                      ? `${r.toolName ?? "tool"} ${r.input ?? ""}`.trim()
                      : r.fileName ?? "reasoning";
                return (
                  <tr
                    key={r.id}
                    onClick={() => void openDrawer(r.threadId)}
                    className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/35"
                  >
                    <td className="whitespace-nowrap px-1.5 py-2 tabular-nums text-muted-foreground">
                      {fmtDetroit(r.startedAt ?? r.updatedAt, false)}
                    </td>
                    <td className="truncate px-1.5 py-2">
                      <span className="font-semibold text-foreground">{r.projectTitle}</span>
                      <span className="text-muted-foreground"> · {r.threadTitle}</span>
                    </td>
                    <td className="px-1.5 py-2">
                      <div className="h-1.5 w-11 overflow-hidden rounded-full bg-muted">
                        <div className={`h-full rounded-full ${barCol}`} style={{ width: `${durPct}%` }} />
                      </div>
                    </td>
                    <td className="truncate px-1.5 py-2">
                      {meta && cat !== "routine" ? (
                        <HubBadge tone={meta.tone}>{meta.label}</HubBadge>
                      ) : r.outlierFlags.length > 0 ? (
                        <HubBadge tone="err">{r.outlierFlags[0]!.replace(/_/g, " ")}</HubBadge>
                      ) : (
                        <HubBadge tone={stMeta.tone}>{stMeta.shortLabel}</HubBadge>
                      )}
                    </td>
                    <td className="truncate px-1.5 py-2 text-foreground" title={thoughtText}>
                      {thoughtText}
                    </td>
                    <td
                      className="truncate px-1.5 py-2 font-mono text-[10.5px] text-muted-foreground"
                      title={cmdText}
                    >
                      {cmdText}
                    </td>
                    <td className="whitespace-nowrap px-1.5 py-2 text-right tabular-nums font-medium">
                      {r.durationMs > 0 ? fmtMs(r.durationMs) : "—"}
                    </td>
                    <td className="whitespace-nowrap px-1.5 py-2 text-right">
                      {isFail ? (
                        <HubBadge tone="err">Exit {r.exitCode ?? "err"}</HubBadge>
                      ) : r.outlierFlags.includes("wait_smell") ? (
                        <HubBadge tone="warn">Wait</HubBadge>
                      ) : (
                        <span className="font-medium text-emerald-600 dark:text-emerald-400">OK</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {traceRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-xs text-muted-foreground">
                    No traces match the current filters.{" "}
                    {hasActiveFilters ? (
                      <button
                        type="button"
                        onClick={clearAllTraceFilters}
                        className="font-medium text-orange-600 hover:underline dark:text-orange-400"
                      >
                        Reset filters
                      </button>
                    ) : null}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </HubPanel>

      {/* Slide-Over Session Assembly-Line Inspector Drawer */}
      {drawerThreadId ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/40"
          onClick={() => setDrawerThreadId(null)}
        >
          <aside
            className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-foreground">
                  {drawerData?.thread?.title ?? "Loading session assembly line…"}
                </h3>
                {drawerData?.thread ? (
                  <p className="truncate text-xs text-muted-foreground">
                    {drawerData.thread.projectTitle} · {drawerData.thread.model ?? "agent"} ·{" "}
                    {fmtDetroit(drawerData.thread.updatedAt)}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {primaryEnvId ? (
                  <HubButton variant="primary" onClick={() => openNativeThread(drawerThreadId)}>
                    Open thread
                  </HubButton>
                ) : null}
                <HubButton onClick={() => setDrawerThreadId(null)}>Close</HubButton>
              </div>
            </div>

            {/* Session Assembly-Line Summary Strip */}
            {drawerData && drawerData.items.length > 0 ? (
              <div className="flex flex-col gap-2 border-b border-border/80 bg-muted/30 px-4 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <span className="font-medium text-foreground">
                    {drawerData.items.length} steps · {fmtMs(drawerTimeline.totalMs)} total wall time
                    {drawerTimeline.failedCount > 0 ? (
                      <span className="ml-1.5 font-semibold text-destructive">
                        · {drawerTimeline.failedCount} failed
                      </span>
                    ) : null}
                  </span>
                  {drawerStageFilter ? (
                    <button
                      type="button"
                      onClick={() => setDrawerStageFilter("")}
                      className="font-medium text-orange-600 hover:underline dark:text-orange-400"
                    >
                      Show all stages
                    </button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {ASSEMBLY_STAGE_ORDER.map((st) => {
                    const stats = drawerTimeline.stageCounts.get(st.id);
                    if (!stats || stats.count === 0) return null;
                    const active = drawerStageFilter === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => setDrawerStageFilter(active ? "" : st.id)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium tabular-nums transition-colors ${
                          active
                            ? "border-orange-500 bg-orange-500/15 text-orange-700 dark:text-orange-300"
                            : "border-border/80 bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: STAGE_META[st.id].barColor }}
                        />
                        <span>{st.shortLabel}</span>
                        <span className="text-foreground/80">
                          {stats.count} ({fmtMs(stats.ms)})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
              {drawerData === null ? (
                <div className="py-10 text-center text-xs text-muted-foreground">Loading timeline…</div>
              ) : drawerTimeline.steps.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">No turn items found.</div>
              ) : (
                drawerTimeline.steps
                  .filter((s) => !drawerStageFilter || s.stage === drawerStageFilter)
                  .map(({ item: it, stage, offsetPct, widthPct }, idx) => {
                    const stMeta = STAGE_META[stage];
                    const cat = it.thoughtCategories[0];
                    const thMeta = cat && cat !== "routine" ? THOUGHT_META[cat] : null;
                    const isFail = it.status === "failed" || (it.exitCode !== null && it.exitCode !== 0);
                    const content =
                      it.text ?? it.input ?? it.fileName ?? it.failureMessage ?? it.title ?? "";
                    const stepLabel =
                      it.type === "dynamic_tool"
                        ? it.toolName ?? "tool"
                        : it.type.replace(/_/g, " ");

                    return (
                      <div
                        key={it.id}
                        className={`rounded-lg border p-3 text-xs ${
                          isFail
                            ? "border-red-500/40 bg-red-500/5"
                            : it.type === "reasoning"
                              ? "border-border bg-muted/35"
                              : "border-border bg-background"
                        }`}
                      >
                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="tabular-nums text-[10.5px] font-medium text-muted-foreground">
                              #{idx + 1}
                            </span>
                            <HubBadge tone={stMeta.tone}>{stMeta.label}</HubBadge>
                            {thMeta ? <HubBadge tone={thMeta.tone}>{thMeta.label}</HubBadge> : null}
                            <span className="truncate font-semibold text-foreground">
                              {stepLabel}
                              {it.exitCode !== null ? ` (exit ${it.exitCode})` : ""}
                            </span>
                          </div>
                          <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                            {it.durationMs > 0 ? (
                              <span className="font-semibold text-foreground">{fmtMs(it.durationMs)}</span>
                            ) : null}
                            {it.durationMs > 0 ? " · " : ""}
                            {fmtDetroit(it.startedAt ?? it.updatedAt, false)}
                          </span>
                        </div>

                        {/* Visual Waterfall Duration Bar */}
                        <div className="mb-2 flex items-center gap-2">
                          <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className="absolute top-0 bottom-0 rounded-full"
                              style={{
                                left: `${offsetPct}%`,
                                width: `${widthPct}%`,
                                backgroundColor: isFail ? "#dc2626" : stMeta.barColor,
                              }}
                            />
                          </div>
                          <span className="w-12 shrink-0 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                            {it.durationMs > 0 ? fmtMs(it.durationMs) : "0ms"}
                          </span>
                        </div>

                        {content ? (
                          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded bg-card p-2 font-mono text-[11px] text-foreground">
                            {content}
                          </pre>
                        ) : null}
                        {it.output ? (
                          <details className="mt-1.5">
                            <summary className="cursor-pointer text-[11px] text-muted-foreground">
                              Output preview
                            </summary>
                            <pre className="mt-1 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded bg-card p-2 font-mono text-[11px] text-muted-foreground">
                              {it.output}
                            </pre>
                          </details>
                        ) : null}
                      </div>
                    );
                  })
              )}
            </div>
          </aside>
        </div>
      ) : null}
    </HubPage>
  );
}
