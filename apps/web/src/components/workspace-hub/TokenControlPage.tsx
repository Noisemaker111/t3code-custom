import { useCallback, useEffect, useState } from "react";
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
import {
  SERIES_COLORS,
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubGet,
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

type SubTab = "overview" | "quotas" | "tools" | "thoughts";

export function TokenControlPage() {
  const navigate = useNavigate();
  const primaryEnvId = usePrimaryEnvironmentId();

  const [days, setDays] = useState(3);
  const [subtab, setSubtab] = useState<SubTab>("overview");
  const [insights, setInsights] = useState<InsightsReport | null>(null);
  const [history, setHistory] = useState<TokenHistoryResponse | null>(null);
  const [quotas, setQuotas] = useState<QuotasResponse | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [catFilter, setCatFilter] = useState<ThoughtCategory | "">("");
  const [outliersOnly, setOutliersOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [drawerThreadId, setDrawerThreadId] = useState<string | null>(null);
  const [drawerData, setDrawerData] = useState<{
    thread: { id: string; title: string; projectTitle: string; model: string | null; updatedAt: string } | null;
    items: TurnItemRecord[];
  } | null>(null);

  const loadAll = useCallback((d: number) => {
    void hubGet<InsightsReport>(`/api/tokens/insights?days=${d}`).then(setInsights).catch(() => {});
    void hubGet<TokenHistoryResponse>("/api/tokens/history?days=30").then(setHistory).catch(() => {});
    void hubGet<QuotasResponse>("/api/tokens/quotas").then(setQuotas).catch(() => {});
  }, []);

  useEffect(() => {
    void loadAll(days);
  }, [days, loadAll]);

  const openDrawer = async (threadId: string) => {
    setDrawerThreadId(threadId);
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
  const limitedPools = pools.filter((p) => p.state === "limited" || (typeof p.usedPct === "number" && p.usedPct >= 85));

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

  const loopByCmd = new Map<string, number>();
  for (const l of insights?.repeatedLoops ?? []) {
    const fam = l.command.split(" ").slice(0, 2).join(" ");
    loopByCmd.set(fam, (loopByCmd.get(fam) ?? 0) + l.count);
  }

  let traceRows = insights?.recentItems ?? [];
  if (typeFilter !== "all") traceRows = traceRows.filter((r) => r.type === typeFilter);
  if (catFilter) traceRows = traceRows.filter((r) => r.thoughtCategories.includes(catFilter));
  if (outliersOnly) traceRows = traceRows.filter((r) => r.outlierFlags.length > 0);
  if (search.trim()) {
    const q = search.trim().toLowerCase();
    traceRows = traceRows.filter(
      (r) =>
        (r.text ?? "").toLowerCase().includes(q) ||
        (r.input ?? "").toLowerCase().includes(q) ||
        r.threadTitle.toLowerCase().includes(q) ||
        r.projectTitle.toLowerCase().includes(q) ||
        (r.toolName ?? "").toLowerCase().includes(q),
    );
  }

  const maxTraceMs = Math.max(...traceRows.slice(0, 75).map((r) => r.durationMs), 1000);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ insights, history, quotas }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `token-control-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <HubPage
      title="Token Control"
      subtitle="Models, Trajectories & Thought Observability"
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
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <HubKpiCard
          label="Token Burn"
          value={fmtCompact(totalTokens)}
          unit="Tokens"
          right={
            <HubSparkline
              values={(history?.byDay ?? []).slice(-14).map((d) => d.totalTokens)}
              color="#2563eb"
              width={56}
              height={18}
            />
          }
          sub={`$${fmtCompact(totalCost)} (30d) · ${(history?.byModel ?? []).length} models`}
        />
        <HubKpiCard
          label={`Command Fail % (${days}d)`}
          value={`${cmdFailPct}%`}
          unit="attempt"
          tone={cmdFailPct > 10 ? "err" : "default"}
          sub={
            insights
              ? `${insights.totals.failedCommands} failed of ${fmtCompact(insights.totals.commands)} cmds`
              : "Scanning…"
          }
        />
        <HubKpiCard
          label="Thought & Loop Analysis"
          value={insights ? fmtCompact(insights.totals.thoughts) : "…"}
          unit="Thoughts"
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
          unit="High use"
          right={limitedPools.length > 0 ? <HubBadge tone="warn">Watch</HubBadge> : undefined}
          sub={
            insights
              ? `${fmtMs(insights.totals.waitSmellMs)} shell waits · ${insights.totals.compactions} compactions`
              : ""
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-12">
        <HubPanel
          title={`Model Fail % & Token Burn (${days}d)`}
          subtitle="Command failure spikes & reasoning friction"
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
            calloutActionLabel="Filter errors"
            onCalloutAction={() => {
              setTypeFilter("command_execution");
              setOutliersOnly(true);
            }}
          />
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[11.5px]">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="py-1.5 pr-2 font-semibold">Model</th>
                  <th className="px-1.5 py-1.5 text-right font-semibold">Tokens</th>
                  <th className="px-1.5 py-1.5 text-right font-semibold">Output</th>
                  <th className="px-1.5 py-1.5 text-right font-semibold">Est. $</th>
                  <th className="py-1.5 pl-1.5 text-right font-semibold">Trend</th>
                </tr>
              </thead>
              <tbody>
                {(history?.byModel ?? []).slice(0, 5).map((m, idx) => (
                  <tr key={`${m.provider}-${m.model}`} className="border-b border-border/60 last:border-0">
                    <td className="max-w-32 truncate py-1.5 pr-2 font-medium text-foreground" title={m.model}>
                      {m.model}
                    </td>
                    <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtCompact(m.totalTokens)}</td>
                    <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtCompact(m.outputTokens)}</td>
                    <td className="px-1.5 py-1.5 text-right tabular-nums">${fmtCompact(m.costUsd)}</td>
                    <td className="py-1.5 pl-1.5 text-right">
                      <HubSparkline
                        values={(history?.byDay ?? []).slice(-10).map((d) => d.totalTokens)}
                        color={SERIES_COLORS[idx % SERIES_COLORS.length]}
                        width={54}
                        height={16}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HubPanel>

        <HubPanel
          title="Per-Tool Reliability & Repeat-Loop Detector"
          subtitle="Ranked by total wall time spent"
          footer={
            insights
              ? `Avg command fail: ${cmdFailPct}% · ${insights.repeatedLoops.length} repeat loops · ${fmtMs(insights.totals.waitSmellMs)} in shell waits`
              : undefined
          }
          className="xl:col-span-4"
        >
          <div className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-[11px]">
              <colgroup>
                <col className="w-[34%]" />
                <col className="w-[12%]" />
                <col className="w-[15%]" />
                <col className="w-[13%]" />
                <col className="w-[13%]" />
                <col className="w-[13%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="py-1.5 pr-1 font-semibold">Tool Name</th>
                  <th className="px-1 py-1.5 text-right font-semibold">Calls</th>
                  <th className="px-1 py-1.5 text-right font-semibold">Fail %</th>
                  <th className="px-1 py-1.5 text-right font-semibold">Loops</th>
                  <th className="px-1 py-1.5 text-right font-semibold">P95</th>
                  <th className="py-1.5 pl-1 text-right font-semibold">Total</th>
                </tr>
              </thead>
              <tbody>
                {(insights?.toolStats ?? []).slice(0, 9).map((t) => {
                  const fp = t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
                  const loops = loopByCmd.get(t.name) ?? 0;
                  const failCell =
                    fp >= 15
                      ? "bg-red-500/15 font-semibold text-red-700 dark:text-red-300"
                      : fp >= 5
                        ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                        : "";
                  return (
                    <tr key={t.name} className="border-b border-border/60 last:border-0 hover:bg-muted/30">
                      <td className="truncate py-2 pr-1 font-mono text-[10.5px] font-medium" title={t.name}>
                        {t.name}
                      </td>
                      <td className="px-1 py-2 text-right tabular-nums">{fmtCompact(t.count)}</td>
                      <td className={`rounded px-1 py-2 text-right tabular-nums ${failCell}`}>{fp}%</td>
                      <td className="px-1 py-2 text-right tabular-nums">
                        {loops > 0 ? (
                          <HubBadge tone={loops >= 10 ? "err" : "warn"}>{loops}x</HubBadge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-1 py-2 text-right tabular-nums">{fmtMs(t.p95Ms)}</td>
                      <td className="py-2 pl-1 text-right tabular-nums font-medium">{fmtMs(t.totalMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </HubPanel>

        <HubPanel
          title="Thought Classification & Outlier Patterns"
          subtitle="Click any cluster to filter traces below"
          right={
            catFilter ? (
              <button
                type="button"
                onClick={() => {
                  setCatFilter("");
                  setTypeFilter("all");
                }}
                className="text-xs font-medium text-primary hover:underline"
              >
                Reset
              </button>
            ) : null
          }
          className="xl:col-span-4"
        >
          {insights ? (
            <HubThoughtScatter
              breakdown={insights.thoughtBreakdown}
              activeCategory={catFilter}
              onSelectCategory={(c) => {
                setCatFilter(c);
                setTypeFilter(c ? "reasoning" : "all");
              }}
            />
          ) : null}

          <div className="text-[11.5px] font-semibold text-foreground">Ranked auto-classified patterns</div>
          <div className="flex flex-col gap-1.5">
            {(insights?.leads ?? []).slice(0, 3).map((l) => {
              const maxOcc = Math.max(...(insights?.leads ?? []).map((x) => x.occurrences), 1);
              const pct = Math.max(10, Math.round((l.occurrences / maxOcc) * 100));
              return (
                <div key={l.id} className="grid grid-cols-[minmax(0,1fr)_58px_36px] items-center gap-2 text-[11.5px]">
                  <span className="truncate text-foreground" title={l.evidence}>
                    {l.title}
                  </span>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-slate-500/80 dark:bg-slate-400"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="text-right tabular-nums text-muted-foreground">{l.occurrences}x</span>
                </div>
              );
            })}
          </div>

          {pools.filter((p) => typeof p.usedPct === "number").length > 0 ? (
            <div className="mt-0.5 border-t border-border/70 pt-2">
              <div className="mb-1.5 text-[11.5px] font-semibold text-foreground">Live Plan Pool Limits</div>
              <div className="flex flex-col gap-1.5">
                {pools
                  .filter((p) => typeof p.usedPct === "number")
                  .slice(0, 4)
                  .map((p) => (
                    <HubQuotaSegments
                      key={p.id}
                      label={p.name.split("(")[0]!.trim()}
                      valueLabel={`${Math.round(p.usedPct ?? 0)}%`}
                      pct={p.usedPct ?? 0}
                    />
                  ))}
              </div>
            </div>
          ) : null}
        </HubPanel>
      </div>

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

      <HubPanel
        title="Agent Trajectories, Thoughts & Command Traces"
        subtitle="Click any row to inspect the full session timeline or jump into the thread"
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
                <th className="px-1.5 py-2 font-semibold">Thought Class</th>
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
                const isFail = r.status === "failed" || (r.exitCode !== null && r.exitCode !== 0);
                const durPct = Math.min(100, Math.max(6, Math.round((r.durationMs / maxTraceMs) * 100)));
                const barCol =
                  r.durationMs >= 30_000 ? "bg-red-500" : r.durationMs >= 8_000 ? "bg-amber-500" : "bg-blue-500";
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
                      {meta ? (
                        <HubBadge tone={meta.tone}>{meta.label}</HubBadge>
                      ) : r.outlierFlags.length > 0 ? (
                        <HubBadge tone="err">{r.outlierFlags[0]!.replace(/_/g, " ")}</HubBadge>
                      ) : (
                        <HubBadge tone="neutral">
                          {r.type === "dynamic_tool" ? r.toolName ?? "tool" : r.type.replace(/_/g, " ")}
                        </HubBadge>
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
            </tbody>
          </table>
        </div>
      </HubPanel>

      {drawerThreadId ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/35"
          onClick={() => setDrawerThreadId(null)}
        >
          <aside
            className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-foreground">
                  {drawerData?.thread?.title ?? "Loading session…"}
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
            <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
              {drawerData === null ? (
                <div className="py-10 text-center text-xs text-muted-foreground">Loading timeline…</div>
              ) : drawerData.items.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">No turn items found.</div>
              ) : (
                drawerData.items.map((it) => {
                  const content = it.text ?? it.input ?? it.fileName ?? it.failureMessage ?? it.title ?? "";
                  return (
                    <div
                      key={it.id}
                      className={`rounded-lg border border-border p-3 text-xs ${
                        it.type === "reasoning" ? "bg-muted/40" : "bg-background"
                      }`}
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">
                          {it.type === "dynamic_tool" ? it.toolName ?? "tool" : it.type.replace(/_/g, " ")}
                          {it.exitCode !== null ? ` (exit ${it.exitCode})` : ""}
                        </span>
                        <span className="tabular-nums text-muted-foreground">
                          {it.durationMs > 0 ? `${fmtMs(it.durationMs)} · ` : ""}
                          {fmtDetroit(it.startedAt ?? it.updatedAt, false)}
                        </span>
                      </div>
                      {content ? (
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-card p-2 font-mono text-[11px] text-foreground">
                          {content}
                        </pre>
                      ) : null}
                      {it.output ? (
                        <details className="mt-1.5">
                          <summary className="cursor-pointer text-[11px] text-muted-foreground">Output</summary>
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
