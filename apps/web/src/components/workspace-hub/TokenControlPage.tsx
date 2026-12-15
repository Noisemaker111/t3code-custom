import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  HubBadge,
  HubButton,
  HubDateRangePill,
  HubKpiCard,
  HubPage,
  HubPanel,
  HubQuotaSegments,
  HubSegmented,
  type HubTone,
} from "./ui";
import {
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubGet,
  hubPeek,
  type InsightsReport,
  type QuotasResponse,
  type TokenHistoryResponse,
} from "./hubApi";

type RoutingTelemetry = {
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

type ControlTab = "quotas" | "failures";
type TraceFilter = "all" | "reasoning" | "command_execution" | "dynamic_tool" | "error";

const JUNK_TOOL_RE = /^(?:reasoning|run schedule|pidout\s*=|preparing workspace)$/i;

function fmtResetClock(resetsAt: number | null | undefined): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return "—";
  const diffMin = Math.max(0, Math.round((resetsAt - Date.now()) / 60_000));
  const rel = diffMin >= 1440 ? `${Math.round(diffMin / 1440)}d` : diffMin >= 60 ? `${Math.round(diffMin / 60)}h` : `${diffMin}m`;
  return `${fmtDetroit(new Date(resetsAt).toISOString(), false)} (${rel})`;
}

export function TokenControlPage() {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const [days, setDays] = useState(7);
  const [tab, setTab] = useState<ControlTab>("quotas");
  const [traceFilter, setTraceFilter] = useState<TraceFilter>("all");
  const [outliersOnly, setOutliersOnly] = useState(false);
  const [search, setSearch] = useState("");

  const [quotas, setQuotas] = useState<QuotasResponse | null>(() => hubPeek("/api/tokens/quotas"));
  const [history, setHistory] = useState<TokenHistoryResponse | null>(() => hubPeek("/api/tokens/history"));
  const [insights, setInsights] = useState<InsightsReport | null>(() =>
    hubPeek(`/api/tokens/insights?days=${days}`),
  );
  const [routing, setRouting] = useState<RoutingTelemetry | null>(() => hubPeek("/api/tokens/routing"));
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (force = false) => {
      setLoading(true);
      const q = force ? "&refresh=1" : "";
      const q1 = force ? "?refresh=1" : "";
      try {
        const [qRes, hRes, iRes, rRes] = await Promise.allSettled([
          hubGet<QuotasResponse>(`/api/tokens/quotas${q1}`, { force }),
          hubGet<TokenHistoryResponse>(`/api/tokens/history?days=${Math.max(days, 14)}${q}`, { force }),
          hubGet<InsightsReport>(`/api/tokens/insights?days=${days}${q}`, { force }),
          hubGet<RoutingTelemetry>(`/api/tokens/routing${q1}`, { force }),
        ]);
        if (qRes.status === "fulfilled") setQuotas(qRes.value);
        if (hRes.status === "fulfilled") setHistory(hRes.value);
        if (iRes.status === "fulfilled") setInsights(iRes.value);
        if (rRes.status === "fulfilled") setRouting(rRes.value);
      } finally {
        setLoading(false);
      }
    },
    [days],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Dedupe model burn by normalized model name so the same model never appears twice.
  const models = useMemo(() => {
    const byKey = new Map<
      string,
      { model: string; providers: Set<string>; total: number; cached: number; uncached: number; output: number; costUsd: number }
    >();
    for (const row of history?.byModel ?? []) {
      const key = row.model.toLowerCase();
      const cur = byKey.get(key) ?? {
        model: row.model,
        providers: new Set<string>(),
        total: 0,
        cached: 0,
        uncached: 0,
        output: 0,
        costUsd: 0,
      };
      cur.providers.add(row.provider);
      cur.total += row.totalTokens;
      cur.cached += row.cachedTokens;
      cur.uncached += row.inputTokens;
      cur.output += row.outputTokens;
      cur.costUsd += row.costUsd;
      byKey.set(key, cur);
    }
    return [...byKey.values()].sort((a, b) => b.total - a.total);
  }, [history]);

  const totals = useMemo(() => {
    const daysArr = history?.byDay ?? [];
    const totalTokens = daysArr.reduce((a, d) => a + d.totalTokens, 0);
    const totalCached = daysArr.reduce((a, d) => a + d.cachedTokens, 0);
    const totalUncached = daysArr.reduce((a, d) => a + d.inputTokens, 0);
    const totalCost = daysArr.reduce((a, d) => a + d.costUsd, 0);
    const denom = totalCached + totalUncached;
    const cachePct = denom > 0 ? Math.round((totalCached / denom) * 1000) / 10 : 0;
    return { totalTokens, totalCached, totalUncached, totalCost, cachePct };
  }, [history]);

  const pools = useMemo(
    () =>
      (quotas?.data?.pools ?? [])
        .filter((p) => typeof p.usedPct === "number")
        .toSorted((a, b) => (b.usedPct ?? 0) - (a.usedPct ?? 0)),
    [quotas],
  );

  const hottestPool = pools[0];
  const cmdFailPct =
    insights && insights.totals.commands > 0
      ? Math.round((insights.totals.failedCommands / insights.totals.commands) * 1000) / 10
      : 0;

  const cleanTools = useMemo(
    () =>
      (insights?.toolStats ?? [])
        .filter((t) => t.name && !JUNK_TOOL_RE.test(t.name.trim()))
        .slice(0, 12),
    [insights],
  );

  const traces = useMemo(() => {
    let rows = insights?.recentItems ?? [];
    if (traceFilter !== "all") rows = rows.filter((r) => r.type === traceFilter);
    if (outliersOnly) rows = rows.filter((r) => r.outlierFlags.length > 0 || r.status === "failed");
    const q = search.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (r) =>
          (r.text ?? "").toLowerCase().includes(q) ||
          (r.input ?? "").toLowerCase().includes(q) ||
          r.threadTitle.toLowerCase().includes(q) ||
          r.projectTitle.toLowerCase().includes(q) ||
          (r.toolName ?? "").toLowerCase().includes(q),
      );
    }
    return rows.slice(0, 60);
  }, [insights, traceFilter, outliersOnly, search]);

  const openThread = (threadId: string) => {
    if (!environmentId || !threadId) return;
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };

  return (
    <HubPage
      title="Token Control"
      subtitle={`${days}d quotas, Ettin routing & friction`}
      headerCenter={
        <HubSegmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "quotas", label: "Quotas & Routing" },
            { value: "failures", label: "Failures & Traces" },
          ]}
        />
      }
      headerRight={
        <>
          <HubDateRangePill days={days} onChange={setDays} options={[1, 3, 7, 14, 30]} />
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
            { value: "quotas", label: "Quotas & Routing" },
            { value: "failures", label: "Failures & Traces" },
          ]}
        />
      </div>

      {/* 4 clean, breathable KPI tiles */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <HubKpiCard
          label="Prompt cache shield"
          value={`${totals.cachePct}%`}
          sub={`${fmtCompact(totals.totalCached)} cached · ${fmtCompact(totals.totalUncached)} uncached`}
          tone={totals.cachePct < 92 ? "warn" : "default"}
        />
        <HubKpiCard
          label="Hottest plan pool"
          value={hottestPool ? `${Math.round(hottestPool.usedPct ?? 0)}%` : "—"}
          sub={
            hottestPool
              ? `${hottestPool.name.replace(/\s*\([^)]*\)/g, "")} · resets ${fmtResetClock(hottestPool.resetsAt)}`
              : "No pool telemetry"
          }
          tone={(hottestPool?.usedPct ?? 0) >= 90 ? "err" : (hottestPool?.usedPct ?? 0) >= 75 ? "warn" : "default"}
        />
        <HubKpiCard
          label={`Command fail rate (${days}d)`}
          value={`${cmdFailPct}%`}
          sub={
            insights
              ? `${insights.totals.failedCommands} failed / ${fmtCompact(insights.totals.commands)} · ${fmtMs(insights.retryWasteMs)} waste`
              : "Loading..."
          }
          tone={cmdFailPct >= 15 ? "err" : cmdFailPct >= 8 ? "warn" : "default"}
        />
        <HubKpiCard
          label="Ettin decision model"
          value={routing?.available ? fmtCompact(routing.tagged24h) : "Off"}
          unit={routing?.available ? "tagged 24h" : undefined}
          sub={
            routing?.available
              ? `${fmtCompact(routing.taggedTotal)} total · ${routing.recentRoutes.length} routed delegates`
              : "Start tagger daemon"
          }
          tone={!routing?.available ? "warn" : "default"}
        />
      </section>

      {tab === "quotas" ? (
        <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
          {/* Left: Live AI Plan Pools */}
          <HubPanel
            title="Live AI plan pools"
            subtitle="Usage headroom and reset clocks (Detroit time)"
          >
            <div className="flex flex-col gap-3">
              {pools.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">No plan pool readings yet.</div>
              ) : (
                pools.map((p) => {
                  const pct = Math.round(p.usedPct ?? 0);
                  const tone: HubTone = pct >= 90 ? "err" : pct >= 75 ? "warn" : "ok";
                  return (
                    <div key={p.id} className="flex flex-col gap-1.5 border-b border-border/50 pb-2.5 last:border-b-0 last:pb-0">
                      <div className="flex items-center justify-between gap-2 text-[12.5px]">
                        <span className="truncate font-medium text-foreground">{p.name}</span>
                        <div className="flex shrink-0 items-center gap-2 tabular-nums">
                          <span className="text-[11.5px] text-muted-foreground">
                            {p.resetsAt ? `resets ${fmtResetClock(p.resetsAt)}` : p.binding ?? ""}
                          </span>
                          <HubBadge tone={tone}>{pct}%</HubBadge>
                        </div>
                      </div>
                      <HubQuotaSegments usedPct={pct} segments={20} />
                    </div>
                  );
                })
              )}
            </div>
          </HubPanel>

          {/* Right: Deduped Model Burn */}
          <HubPanel
            title="Model token burn"
            subtitle={`Deduplicated across providers · Est. $${totals.totalCost.toFixed(0)} API-equivalent`}
          >
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12.5px]">
                <thead>
                  <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                    <th className="py-2 pr-3">Model</th>
                    <th className="py-2 px-2 text-right">Total</th>
                    <th className="py-2 px-2 text-right">Cache</th>
                    <th className="py-2 px-2 text-right">Output</th>
                    <th className="py-2 pl-2 text-right">API eq.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50 tabular-nums">
                  {models.slice(0, 10).map((m) => {
                    const hit = m.cached + m.uncached > 0 ? Math.round((m.cached / (m.cached + m.uncached)) * 100) : 0;
                    return (
                      <tr key={m.model} className="hover:bg-muted/40">
                        <td className="py-2 pr-3 font-medium text-foreground">
                          <div className="max-w-[200px] truncate" title={`${[...m.providers].join(", ")} / ${m.model}`}>
                            {m.model}
                          </div>
                        </td>
                        <td className="py-2 px-2 text-right">{fmtCompact(m.total)}</td>
                        <td className="py-2 px-2 text-right text-muted-foreground">{hit}%</td>
                        <td className="py-2 px-2 text-right text-muted-foreground">{fmtCompact(m.output)}</td>
                        <td className="py-2 pl-2 text-right whitespace-nowrap">${Math.round(m.costUsd).toLocaleString()}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </HubPanel>

          {/* Full-width bottom: Live Ettin Routing & Drift Telemetry */}
          <HubPanel
            className="xl:col-span-2"
            title="Ettin live routing & thought telemetry"
            subtitle="Trained 68M encoder decisions from telemetry.sqlite (last 24h drift + recent routed delegates)"
          >
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div className="flex flex-col gap-2">
                <div className="text-[12px] font-medium text-muted-foreground">24h friction & drift tags</div>
                {routing?.driftCounts.length ? (
                  routing.driftCounts.map((d) => {
                    const max = Math.max(...routing.driftCounts.map((x) => x.count), 1);
                    const w = Math.max(8, Math.round((d.count / max) * 100));
                    return (
                      <div key={d.kind} className="flex flex-col gap-1">
                        <div className="flex items-center justify-between text-[12px]">
                          <span className="truncate font-mono text-foreground">{d.kind}</span>
                          <span className="tabular-nums text-muted-foreground">{d.count}</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div className="h-full rounded-full bg-[#d9480f]" style={{ width: `${w}%` }} />
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="text-xs text-muted-foreground">No drift flags recorded in the last 24h.</div>
                )}
              </div>

              <div className="overflow-x-auto lg:col-span-2">
                <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">Recent Ettin-routed delegates</div>
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-1.5 pr-2">Time</th>
                      <th className="py-1.5 px-2">Project</th>
                      <th className="py-1.5 px-2">Routed target</th>
                      <th className="py-1.5 px-2">Complexity</th>
                      <th className="py-1.5 pl-2">Task</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {(routing?.recentRoutes ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-4 text-center text-xs text-muted-foreground">
                          No hook-routed delegates logged yet — next auto-routed delegate will appear here.
                        </td>
                      </tr>
                    ) : (
                      routing!.recentRoutes.slice(0, 10).map((r) => (
                        <tr key={r.decision_id} className="hover:bg-muted/40">
                          <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums text-muted-foreground">
                            {fmtDetroit(r.ts, false)}
                          </td>
                          <td className="py-1.5 px-2 font-medium">{r.project ?? "—"}</td>
                          <td className="whitespace-nowrap py-1.5 px-2 font-mono text-[11.5px]">
                            {r.chosen_model ?? "?"}
                            {r.chosen_effort ? ` (${r.chosen_effort})` : ""}
                          </td>
                          <td className="py-1.5 px-2">
                            <HubBadge tone={r.task_complexity === "high" ? "warn" : "neutral"}>
                              {r.task_complexity ?? "—"}
                            </HubBadge>
                          </td>
                          <td className="max-w-[280px] truncate py-1.5 pl-2 text-muted-foreground" title={r.prompt_preview ?? ""}>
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
      ) : (
        <div className="flex flex-col gap-3.5">
          <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
            {/* Real tool reliability (filtered) */}
            <HubPanel title="Command & tool bottlenecks" subtitle="Real commands and tools sorted by total wall time">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12.5px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-2 pr-2">Command / Tool</th>
                      <th className="py-2 px-2 text-right">Calls</th>
                      <th className="py-2 px-2 text-right">Fail %</th>
                      <th className="py-2 px-2 text-right">P95</th>
                      <th className="py-2 pl-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50 tabular-nums">
                    {cleanTools.map((t) => {
                      const fp = t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
                      return (
                        <tr key={t.name} className="hover:bg-muted/40">
                          <td className="max-w-[200px] truncate py-2 pr-2 font-mono text-[12px]" title={t.name}>
                            {t.name}
                          </td>
                          <td className="py-2 px-2 text-right">{fmtCompact(t.count)}</td>
                          <td className={`py-2 px-2 text-right font-medium ${fp >= 15 ? "text-destructive" : fp >= 5 ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}>
                            {fp}%
                          </td>
                          <td className="py-2 px-2 text-right text-muted-foreground">{fmtMs(t.p95Ms)}</td>
                          <td className="py-2 pl-2 text-right">{fmtMs(t.totalMs)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </HubPanel>

            {/* Top actionable optimization leads */}
            <HubPanel title="Top friction & waste patterns" subtitle="Highest-impact recurring loops and stalls">
              <div className="flex flex-col gap-2.5">
                {(insights?.leads ?? []).slice(0, 6).map((l, idx) => (
                  <div key={idx} className="flex items-start justify-between gap-3 border-b border-border/50 pb-2 last:border-b-0 last:pb-0">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-foreground">{l.title}</div>
                      <div className="truncate text-[11.5px] text-muted-foreground" title={l.evidence}>
                        {l.evidence}
                      </div>
                    </div>
                    <HubBadge tone={l.severity === "high" ? "err" : "warn"}>{l.occurrences}×</HubBadge>
                  </div>
                ))}
              </div>
            </HubPanel>
          </div>

          {/* Trace inspector */}
          <HubPanel
            title="Session trace inspector"
            subtitle="Click any row to open the thread directly"
            right={
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter thread, tool, command..."
                  className="h-7 rounded-md border border-border bg-background px-2.5 text-[12px] text-foreground outline-none focus:border-foreground/40"
                />
                <HubSegmented
                  value={traceFilter}
                  onChange={setTraceFilter}
                  options={[
                    { value: "all", label: "All" },
                    { value: "command_execution", label: "Commands" },
                    { value: "dynamic_tool", label: "Tools" },
                    { value: "reasoning", label: "Thoughts" },
                    { value: "error", label: "Errors" },
                  ]}
                />
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-muted-foreground">
                  <input type="checkbox" checked={outliersOnly} onChange={(e) => setOutliersOnly(e.target.checked)} />
                  Issues only
                </label>
              </div>
            }
          >
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                    <th className="py-2 pr-2">Time</th>
                    <th className="py-2 px-2">Project · Thread</th>
                    <th className="py-2 px-2">Detail</th>
                    <th className="py-2 px-2 text-right">Duration</th>
                    <th className="py-2 pl-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {traces.map((r, i) => {
                    const isFail = r.status === "failed" || (r.exitCode !== null && r.exitCode !== 0);
                    const detail = r.input || r.text || r.toolName || r.title || "—";
                    return (
                      <tr
                        key={`${r.threadId}-${i}`}
                        onClick={() => openThread(r.threadId)}
                        className="cursor-pointer hover:bg-muted/40"
                      >
                        <td className="whitespace-nowrap py-2 pr-2 tabular-nums text-muted-foreground">
                          {fmtDetroit(r.startedAt || r.updatedAt, false)}
                        </td>
                        <td className="max-w-[220px] truncate py-2 px-2">
                          <span className="font-medium text-foreground">{r.projectTitle}</span>
                          <span className="text-muted-foreground"> · {r.threadTitle}</span>
                        </td>
                        <td className="max-w-[420px] truncate py-2 px-2 font-mono text-[11.5px] text-muted-foreground" title={detail}>
                          {detail}
                        </td>
                        <td className="whitespace-nowrap py-2 px-2 text-right tabular-nums">
                          {r.durationMs > 0 ? fmtMs(r.durationMs) : "—"}
                        </td>
                        <td className="whitespace-nowrap py-2 pl-2">
                          {isFail ? (
                            <HubBadge tone="err">Exit {r.exitCode ?? "err"}</HubBadge>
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
          </HubPanel>
        </div>
      )}
    </HubPage>
  );
}
