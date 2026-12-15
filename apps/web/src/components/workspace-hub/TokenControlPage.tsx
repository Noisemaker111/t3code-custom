import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { MultiLineSvg, SparklineSvg, ThoughtClusterSvg } from "./HubCharts";
import {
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

const THOUGHT_BADGES: Record<ThoughtCategory, { label: string; cls: string }> = {
  stuck_or_confusion: { label: "Outlier / stuck", cls: "bg-red-500/15 text-red-700 dark:text-red-300" },
  doc_or_rule_drift: { label: "Doc drift", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  retry_or_workaround: { label: "Tool retry", cls: "bg-orange-500/15 text-orange-700 dark:text-orange-300" },
  tooling_or_env_friction: { label: "Env friction", cls: "bg-red-500/15 text-red-700 dark:text-red-300" },
  verification_and_proof: { label: "Verify", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  architecture_and_planning: { label: "Design", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  routine: { label: "Routine", cls: "bg-muted text-muted-foreground" },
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

  const loadAll = useCallback(async (d: number) => {
    const [iRes, hRes, qRes] = await Promise.allSettled([
      hubGet<InsightsReport>(`/api/tokens/insights?days=${d}`),
      hubGet<TokenHistoryResponse>("/api/tokens/history?days=30"),
      hubGet<QuotasResponse>("/api/tokens/quotas"),
    ]);
    if (iRes.status === "fulfilled") setInsights(iRes.value);
    if (hRes.status === "fulfilled") setHistory(hRes.value);
    if (qRes.status === "fulfilled") setQuotas(qRes.value);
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
  const tLabels = timeline.map((b) => (b.bucket.length > 10 ? `${b.bucket.slice(5, 10)} ${b.bucket.slice(11)}h` : b.bucket));
  const failSeries = [
    { name: "Command fail %", color: "#dc2626", values: timeline.map((b) => b.failRatePct) },
    {
      name: "Friction thought %",
      color: "#d97706",
      values: timeline.map((b) => (b.thoughts > 0 ? Math.round((b.frictionThoughts / b.thoughts) * 1000) / 10 : 0)),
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

  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ insights, history, quotas }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `token-control-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <SidebarInset className="relative flex h-full min-h-0 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold text-foreground">Token Control</span>
          <span className="text-muted-foreground">/</span>
          <span className="hidden text-muted-foreground sm:inline">Models, Trajectories &amp; Thought Observability</span>
        </div>
        <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          <div className="hidden rounded-md border border-border bg-muted/50 p-0.5 text-xs md:inline-flex">
            {(
              [
                ["overview", "Combined Overview"],
                ["quotas", "Models & Quotas"],
                ["tools", "Tool Trajectories"],
                ["thoughts", "Thought Classifier"],
              ] as const
            ).map(([id, lb]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSubtab(id)}
                className={`rounded px-2 py-0.5 font-medium ${
                  subtab === id ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {lb}
              </button>
            ))}
          </div>
          <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs">
            {[1, 3, 7, 14].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDays(d)}
                className={`rounded px-2 py-0.5 font-medium ${
                  days === d ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {d === 1 ? "24h" : `${d}d`}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={exportJson}
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
          >
            Export JSON
          </button>
        </div>
      </WorkspacePageHeader>

      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Token burn (30d)</div>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="text-2xl font-bold tabular-nums text-foreground">{fmtCompact(totalTokens)}</span>
                <SparklineSvg
                  values={(history?.byDay ?? []).slice(-14).map((d) => d.totalTokens)}
                  color="#2563eb"
                  width={68}
                  height={20}
                />
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                Est. ${totalCost.toFixed(0)} · {(history?.byModel ?? []).length} models
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>Command fail % ({days}d)</span>
                {cmdFailPct > 10 ? (
                  <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-semibold text-destructive">
                    Elevated
                  </span>
                ) : null}
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">{cmdFailPct}%</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {insights ? `${insights.totals.failedCommands} failed of ${fmtCompact(insights.totals.commands)}` : "Scanning…"}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Thought &amp; loop analysis</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">
                {insights ? fmtCompact(insights.totals.thoughts) : "…"}
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {insights
                  ? `${insights.phraseOutliers.length} outlier phrases · ${insights.repeatedLoops.length} repeat loops`
                  : "Classifying…"}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Cache &amp; reasoning</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">{cacheRate}%</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {fmtCompact(totalCached)} cached · {reasPct}% reasoning
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>Plan pools &amp; limits</span>
                {limitedPools.length > 0 ? (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    High use
                  </span>
                ) : null}
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">
                {limitedPools.length} / {pools.length}
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {insights ? `${fmtMs(insights.totals.waitSmellMs)} shell waits · ${insights.totals.compactions} compactions` : ""}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 xl:col-span-4">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Fail % &amp; model burn</h2>
                <p className="text-xs text-muted-foreground">Command fail rate &amp; thought friction trend</p>
              </div>
              <MultiLineSvg
                labels={tLabels}
                series={failSeries}
                height={156}
                formatY={(v) => `${v.toFixed(0)}%`}
                peakTitle="Fail spike"
              />
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="py-1.5 pr-2 font-semibold">Model</th>
                      <th className="px-1.5 py-1.5 text-right font-semibold">Tokens</th>
                      <th className="px-1.5 py-1.5 text-right font-semibold">Output</th>
                      <th className="py-1.5 pl-1.5 text-right font-semibold">Est. $</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(history?.byModel ?? []).slice(0, 6).map((m) => (
                      <tr key={`${m.provider}-${m.model}`} className="border-b border-border/60 last:border-0">
                        <td className="max-w-36 truncate py-1.5 pr-2 font-medium text-foreground" title={m.model}>
                          {m.model}
                        </td>
                        <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtCompact(m.totalTokens)}</td>
                        <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtCompact(m.outputTokens)}</td>
                        <td className="py-1.5 pl-1.5 text-right tabular-nums">${m.costUsd.toFixed(0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 xl:col-span-4">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Per-tool reliability &amp; repeat loops</h2>
                <p className="text-xs text-muted-foreground">Sorted by total wall time spent</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="py-1.5 pr-2 font-semibold">Tool / Command</th>
                      <th className="px-1.5 py-1.5 text-right font-semibold">Calls</th>
                      <th className="px-1.5 py-1.5 text-right font-semibold">Fail %</th>
                      <th className="px-1.5 py-1.5 text-right font-semibold">P95</th>
                      <th className="py-1.5 pl-1.5 text-right font-semibold">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(insights?.toolStats ?? []).slice(0, 9).map((t) => {
                      const fp = t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
                      const loops = loopByCmd.get(t.name) ?? 0;
                      const heat =
                        fp >= 15
                          ? "bg-red-500/15 font-semibold text-red-700 dark:text-red-300"
                          : fp >= 5
                            ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                            : "";
                      return (
                        <tr key={t.name} className="border-b border-border/60 last:border-0">
                          <td className="max-w-36 truncate py-1.5 pr-2 font-mono text-[11.5px]" title={t.name}>
                            {t.name}
                            {loops > 0 ? (
                              <span className="ml-1 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                {loops}x
                              </span>
                            ) : null}
                          </td>
                          <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtCompact(t.count)}</td>
                          <td className={`rounded px-1.5 py-1.5 text-right tabular-nums ${heat}`}>{fp}%</td>
                          <td className="px-1.5 py-1.5 text-right tabular-nums">{fmtMs(t.p95Ms)}</td>
                          <td className="py-1.5 pl-1.5 text-right tabular-nums">{fmtMs(t.totalMs)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 xl:col-span-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Thought classification &amp; outliers</h2>
                  <p className="text-xs text-muted-foreground">Click a cluster to filter traces below</p>
                </div>
                {catFilter ? (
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
                ) : null}
              </div>

              {insights ? (
                <ThoughtClusterSvg
                  breakdown={insights.thoughtBreakdown}
                  activeCategory={catFilter}
                  onSelectCategory={(c) => {
                    setCatFilter(c);
                    setTypeFilter(c ? "reasoning" : "all");
                  }}
                />
              ) : null}

              <div className="text-xs font-semibold text-foreground">Ranked optimization patterns</div>
              <div className="flex flex-col gap-2">
                {(insights?.leads ?? []).slice(0, 4).map((l) => {
                  const maxOcc = Math.max(...(insights?.leads ?? []).map((x) => x.occurrences), 1);
                  const pct = Math.max(8, Math.round((l.occurrences / maxOcc) * 100));
                  return (
                    <div key={l.id} className="flex flex-col gap-1">
                      <div className="flex justify-between gap-2 text-xs">
                        <span className="truncate text-foreground" title={l.evidence}>
                          {l.title}
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">{l.occurrences}x</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full ${l.severity === "high" ? "bg-red-500" : "bg-amber-500"}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              {pools.filter((p) => typeof p.usedPct === "number").length > 0 ? (
                <div className="border-t border-border pt-2">
                  <div className="mb-1.5 text-xs font-semibold text-foreground">Live AI plan pools</div>
                  <div className="flex flex-col gap-2">
                    {pools
                      .filter((p) => typeof p.usedPct === "number")
                      .slice(0, 4)
                      .map((p) => {
                        const pct = Math.min(100, p.usedPct ?? 0);
                        const filled = Math.round((pct / 100) * 16);
                        const col = pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-blue-500";
                        return (
                          <div key={p.id} className="flex flex-col gap-1">
                            <div className="flex justify-between text-xs">
                              <span className="truncate text-foreground">{p.name}</span>
                              <span className="font-semibold tabular-nums">{Math.round(pct)}%</span>
                            </div>
                            <div className="grid h-1.5 grid-cols-16 gap-0.5">
                              {Array.from({ length: 16 }, (_, i) => (
                                <span key={i} className={`rounded-[2px] ${i < filled ? col : "bg-muted"}`} />
                              ))}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              ) : null}
            </section>
          </div>

          {subtab === "thoughts" && insights && insights.phraseOutliers.length > 0 ? (
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Recurring outlier thought phrases</h2>
                <p className="text-xs text-muted-foreground">
                  Multi-thread friction phrases extracted from reasoning blocks for doc &amp; agent tuning
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="px-2 py-1.5 font-semibold">Phrase</th>
                      <th className="px-2 py-1.5 font-semibold">Category</th>
                      <th className="px-2 py-1.5 text-right font-semibold">Count</th>
                      <th className="px-2 py-1.5 text-right font-semibold">Threads</th>
                      <th className="px-2 py-1.5 font-semibold">Sample thought</th>
                    </tr>
                  </thead>
                  <tbody>
                    {insights.phraseOutliers.slice(0, 20).map((p) => {
                      const badge = THOUGHT_BADGES[p.category];
                      return (
                        <tr
                          key={p.phrase}
                          onClick={() => void openDrawer(p.sampleThreadId)}
                          className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/40"
                        >
                          <td className="px-2 py-2 font-mono font-semibold text-foreground">{p.phrase}</td>
                          <td className="px-2 py-2">
                            <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.cls}`}>{badge.label}</span>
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
            </section>
          ) : null}

          <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Agent trajectories, thoughts &amp; command traces</h2>
                <p className="text-xs text-muted-foreground">Click any row to inspect the full session or jump into the thread</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter thoughts, commands, tools…"
                  className="w-52 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground"
                />
                <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs">
                  {(
                    [
                      ["all", "All"],
                      ["reasoning", "Thoughts"],
                      ["command_execution", "Commands"],
                      ["dynamic_tool", "Tools"],
                      ["error", "Errors"],
                    ] as const
                  ).map(([k, lb]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => {
                        setTypeFilter(k);
                        if (k !== "reasoning") setCatFilter("");
                      }}
                      className={`rounded px-2 py-0.5 font-medium ${
                        typeFilter === k ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {lb}
                    </button>
                  ))}
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={outliersOnly}
                    onChange={(e) => setOutliersOnly(e.target.checked)}
                  />
                  <span>Outliers only</span>
                </label>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="px-2 py-2 font-semibold">Time</th>
                    <th className="px-2 py-2 font-semibold">Project · Thread</th>
                    <th className="px-2 py-2 font-semibold">Class / Flags</th>
                    <th className="px-2 py-2 font-semibold">Thought / Tool / Command</th>
                    <th className="px-2 py-2 text-right font-semibold">Duration</th>
                    <th className="px-2 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {traceRows.slice(0, 75).map((r) => {
                    const cat = r.thoughtCategories[0];
                    const badge = cat ? THOUGHT_BADGES[cat] : null;
                    const body = r.text ?? r.input ?? r.fileName ?? r.failureMessage ?? r.title ?? "—";
                    const isFail = r.status === "failed" || (r.exitCode !== null && r.exitCode !== 0);
                    return (
                      <tr
                        key={r.id}
                        onClick={() => void openDrawer(r.threadId)}
                        className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/40"
                      >
                        <td className="whitespace-nowrap px-2 py-2 tabular-nums text-muted-foreground">
                          {fmtDetroit(r.startedAt ?? r.updatedAt, false)}
                        </td>
                        <td className="max-w-52 truncate px-2 py-2">
                          <span className="font-semibold text-foreground">{r.projectTitle}</span>
                          <span className="text-muted-foreground"> · {r.threadTitle}</span>
                        </td>
                        <td className="px-2 py-2">
                          {badge ? (
                            <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.cls}`}>{badge.label}</span>
                          ) : r.outlierFlags.length > 0 ? (
                            <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:text-red-300">
                              {r.outlierFlags[0]!.replace(/_/g, " ")}
                            </span>
                          ) : (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                              {r.type === "dynamic_tool" ? r.toolName ?? "tool" : r.type.replace(/_/g, " ")}
                            </span>
                          )}
                        </td>
                        <td
                          className={`max-w-md truncate px-2 py-2 ${r.type === "command_execution" ? "font-mono text-[11.5px]" : ""}`}
                          title={body}
                        >
                          {body}
                        </td>
                        <td className="px-2 py-2 text-right tabular-nums">
                          {r.durationMs > 0 ? fmtMs(r.durationMs) : "—"}
                        </td>
                        <td className="px-2 py-2">
                          {isFail ? (
                            <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-semibold text-destructive">
                              Exit {r.exitCode ?? "err"}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">{r.status}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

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
                  <button
                    type="button"
                    onClick={() => openNativeThread(drawerThreadId)}
                    className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground"
                  >
                    Open thread
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setDrawerThreadId(null)}
                  className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                >
                  Close
                </button>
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
    </SidebarInset>
  );
}
