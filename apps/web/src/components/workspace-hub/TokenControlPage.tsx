import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon, BrainCircuitIcon } from "lucide-react";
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
  type BudgetLedgerResponse,
  type EttinStatusResponse,
  type GcpCreditsQuotaResponse,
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

type ControlTab = "quotas" | "ettin" | "agents";
type TraceFilter = "all" | "reasoning" | "command_execution" | "dynamic_tool" | "error";

const JUNK_TOOL_RE = /^(?:reasoning|run schedule|pidout\s*=|preparing workspace)$/i;

function fmtResetClock(resetsAt: number | null | undefined): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return "—";
  const diffMin = Math.max(0, Math.round((resetsAt - Date.now()) / 60_000));
  const rel =
    diffMin >= 1440
      ? `${Math.round(diffMin / 1440)}d`
      : diffMin >= 60
        ? `${Math.round(diffMin / 60)}h`
        : `${diffMin}m`;
  return `${fmtDetroit(new Date(resetsAt).toISOString(), false)} (${rel})`;
}

const HEAD_LABELS: Array<{
  key: keyof EttinStatusResponse["health"]["heads"];
  label: string;
}> = [
  { key: "routeLoaded", label: "Route" },
  { key: "taskSizerLoaded", label: "Task sizer" },
  { key: "rerankerLoaded", label: "Reranker" },
  { key: "sideLaneLoaded", label: "Side lane" },
  { key: "unifiedProfilerLoaded", label: "Profiler" },
];

export function TokenControlPage() {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const [days, setDays] = useState(7);
  const [tab, setTab] = useState<ControlTab>("quotas");
  const [traceFilter, setTraceFilter] = useState<TraceFilter>("all");
  const [outliersOnly, setOutliersOnly] = useState(false);
  const [search, setSearch] = useState("");

  const [quotas, setQuotas] = useState<QuotasResponse | null>(() => hubPeek("/api/tokens/quotas"));
  const [gcpCredits, setGcpCredits] = useState<GcpCreditsQuotaResponse | null>(() =>
    hubPeek("/api/usage/gcp-credits"),
  );
  const [budget, setBudget] = useState<BudgetLedgerResponse | null>(() =>
    hubPeek("/api/usage/budget"),
  );
  const [history, setHistory] = useState<TokenHistoryResponse | null>(() =>
    hubPeek("/api/tokens/history"),
  );
  const [insights, setInsights] = useState<InsightsReport | null>(() =>
    hubPeek(`/api/tokens/insights?days=${days}`),
  );
  const [routing, setRouting] = useState<RoutingTelemetry | null>(() =>
    hubPeek("/api/tokens/routing"),
  );
  const [ettinStatus, setEttinStatus] = useState<EttinStatusResponse | null>(() =>
    hubPeek("/api/ettin/status"),
  );
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (force = false) => {
      setLoading(true);
      const q = force ? "&refresh=1" : "";
      const q1 = force ? "?refresh=1" : "";
      const [qRes, gRes, bRes, hRes, iRes, rRes, eRes] = await Promise.allSettled([
        hubGet<QuotasResponse>(`/api/tokens/quotas${q1}`, { force }),
        hubGet<GcpCreditsQuotaResponse>("/api/usage/gcp-credits", { force }),
        hubGet<BudgetLedgerResponse>("/api/usage/budget", { force }),
        hubGet<TokenHistoryResponse>(`/api/tokens/history?days=${Math.max(days, 14)}${q}`, {
          force,
        }),
        hubGet<InsightsReport>(`/api/tokens/insights?days=${days}${q}`, { force }),
        hubGet<RoutingTelemetry>(`/api/tokens/routing${q1}`, { force }),
        hubGet<EttinStatusResponse>(`/api/ettin/status${q1}`, { force }),
      ]);
      if (qRes.status === "fulfilled") setQuotas(qRes.value);
      if (gRes.status === "fulfilled") setGcpCredits(gRes.value);
      if (bRes.status === "fulfilled") setBudget(bRes.value);
      if (hRes.status === "fulfilled") setHistory(hRes.value);
      if (iRes.status === "fulfilled") setInsights(iRes.value);
      if (rRes.status === "fulfilled") setRouting(rRes.value);
      if (eRes.status === "fulfilled") setEttinStatus(eRes.value);
      setLoading(false);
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
      {
        model: string;
        providers: Set<string>;
        total: number;
        cached: number;
        uncached: number;
        output: number;
        costUsd: number;
      }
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
      cur.cached += row.cachedTokens ?? 0;
      cur.uncached += row.inputTokens ?? 0;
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
    const totalOutput = daysArr.reduce((a, d) => a + d.outputTokens, 0);
    const totalCost = daysArr.reduce((a, d) => a + d.costUsd, 0);
    const denom = totalCached + totalUncached;
    const cachePct = denom > 0 ? Math.round((totalCached / denom) * 1000) / 10 : 0;
    return { totalTokens, totalCached, totalUncached, totalOutput, totalCost, cachePct };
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

  const effectiveRouting = ettinStatus?.routing ?? routing;
  const ettinOnline = Boolean(ettinStatus?.health.ok);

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

  const tabOptions: Array<{ value: ControlTab; label: string }> = [
    { value: "quotas", label: "Quotas & Models" },
    { value: "ettin", label: "Ettin & Routing" },
    { value: "agents", label: "Agents & Friction" },
  ];

  const projectBudgets = insights?.projectBudgets ?? [];
  const modelReliability = insights?.modelReliability ?? [];
  const repeatedLoops = insights?.repeatedLoops ?? [];

  return (
    <HubPage
      title="Token Control"
      subtitle={`${days}d tokens, credits, Ettin routing & agents`}
      headerCenter={<HubSegmented value={tab} onChange={setTab} options={tabOptions} />}
      headerRight={
        <>
          <HubDateRangePill days={days} />
          <HubSegmented
            value={days}
            onChange={setDays}
            options={[
              { value: 1, label: "1d" },
              { value: 3, label: "3d" },
              { value: 7, label: "7d" },
              { value: 14, label: "14d" },
              { value: 30, label: "30d" },
            ]}
          />
          <HubButton onClick={() => void load(true)} disabled={loading}>
            {loading ? "Refreshing..." : "Refresh"}
          </HubButton>
        </>
      }
      statusLeft={`${fmtCompact(totals.totalTokens)} tokens (${fmtCompact(totals.totalOutput)} output) · Est. $${Math.round(totals.totalCost).toLocaleString()} API eq. · ${insights ? `${insights.threadsScanned} threads scanned` : "syncing agent insights"}`}
      statusRight={`Detroit: ${fmtDetroit(history?.readAt ?? insights?.generatedAt ?? new Date().toISOString())}`}
    >
      {/* Mobile switcher */}
      <div className="lg:hidden">
        <HubSegmented value={tab} onChange={setTab} options={tabOptions} />
      </div>

      {/* 4 clean KPI tiles */}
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
          tone={
            (hottestPool?.usedPct ?? 0) >= 90
              ? "err"
              : (hottestPool?.usedPct ?? 0) >= 75
                ? "warn"
                : "default"
          }
        />
        <HubKpiCard
          label={`Command fail rate (${days}d)`}
          value={`${cmdFailPct}%`}
          sub={
            insights
              ? `${insights.totals.failedCommands} failed / ${fmtCompact(insights.totals.commands)} · ${fmtMs(insights.retryWasteMs ?? 0)} waste`
              : "Loading..."
          }
          tone={cmdFailPct >= 15 ? "err" : cmdFailPct >= 8 ? "warn" : "default"}
          onClick={() => setTab("agents")}
        />
        <HubKpiCard
          label="Ettin decision model"
          value={effectiveRouting?.available ? fmtCompact(effectiveRouting.tagged24h) : "Off"}
          {...(effectiveRouting?.available ? { unit: "tagged 24h" } : {})}
          sub={
            ettinOnline
              ? `Live · ${fmtCompact(effectiveRouting?.taggedTotal ?? 0)} total · ${effectiveRouting?.recentRoutes.length ?? 0} recent`
              : effectiveRouting?.available
                ? `${fmtCompact(effectiveRouting.taggedTotal)} total · daemon offline`
                : "Start tagger daemon"
          }
          tone={!effectiveRouting?.available ? "warn" : "default"}
          onClick={() => setTab("ettin")}
        />
      </section>

      {tab === "quotas" ? (
        <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
          {/* Left: Live AI Plan Pools + GCP Credits */}
          <HubPanel
            title="Live AI plan pools & GCP credits"
            subtitle="Usage headroom, Vertex AI credit grants & reset clocks (Detroit time)"
          >
            <div className="flex flex-col gap-3">
              {pools.length === 0 ? (
                <div className="py-4 text-center text-xs text-muted-foreground">
                  {quotas?.error
                    ? `Plan pool source unavailable (${quotas.error}).`
                    : "No plan pool readings yet."}
                </div>
              ) : (
                pools.map((p) => {
                  const pct = Math.round(p.usedPct ?? 0);
                  const statusText = p.resetsAt
                    ? `resets ${fmtResetClock(p.resetsAt)}`
                    : (p.binding ?? undefined);
                  return (
                    <div
                      key={p.id}
                      className="border-b border-border/50 pb-2.5 last:border-b-0 last:pb-0"
                    >
                      <HubQuotaSegments
                        label={p.name}
                        valueLabel={`${pct}%`}
                        pct={pct}
                        segments={20}
                        {...(statusText
                          ? { status: pct >= 90 ? "Limited" : pct >= 70 ? "High" : "OK" }
                          : {})}
                      />
                      {statusText ? (
                        <div className="mt-1 text-right text-[11px] text-muted-foreground tabular-nums">
                          {statusText}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}

              {/* Google Cloud promotional credit balance from /api/usage/gcp-credits */}
              {gcpCredits && gcpCredits.accounts.length > 0 ? (
                <div className="mt-1 border-t border-border/70 pt-3">
                  <div className="mb-2 text-[11.5px] font-semibold text-foreground">
                    Google Cloud Credits (Vertex AI)
                  </div>
                  <div className="flex flex-col gap-2.5">
                    {gcpCredits.accounts.map((acc) => {
                      const win = acc.windows[0];
                      if (!win) {
                        return (
                          <div
                            key={acc.id}
                            className="rounded-lg bg-muted/40 px-3 py-2 text-[12px] text-muted-foreground"
                          >
                            {acc.label}
                          </div>
                        );
                      }
                      const pct = Math.round(win.usedPercent);
                      return (
                        <div key={acc.id} className="flex flex-col gap-1">
                          <HubQuotaSegments
                            label={acc.label}
                            valueLabel={`${pct}%`}
                            pct={pct}
                            segments={20}
                            status={pct >= 90 ? "Limited" : pct >= 70 ? "High" : "OK"}
                          />
                          <div className="truncate text-[11px] text-muted-foreground">
                            {win.label}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          </HubPanel>

          {/* Right: Deduped Model Burn */}
          <HubPanel
            title="Model token burn"
            subtitle={`Deduplicated across providers · ${fmtCompact(totals.totalOutput)} output · Est. $${totals.totalCost.toFixed(0)} API-eq.`}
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
                  {models.slice(0, 12).map((m) => {
                    const hit =
                      m.cached + m.uncached > 0
                        ? Math.round((m.cached / (m.cached + m.uncached)) * 100)
                        : 0;
                    return (
                      <tr key={m.model} className="hover:bg-muted/40">
                        <td className="py-2 pr-3 font-medium text-foreground">
                          <div
                            className="max-w-[200px] truncate"
                            title={`${[...m.providers].join(", ")} / ${m.model}`}
                          >
                            {m.model}
                          </div>
                        </td>
                        <td className="py-2 px-2 text-right">{fmtCompact(m.total)}</td>
                        <td className="py-2 px-2 text-right text-muted-foreground">{hit}%</td>
                        <td className="py-2 px-2 text-right text-muted-foreground">
                          {fmtCompact(m.output)}
                        </td>
                        <td className="whitespace-nowrap py-2 pl-2 text-right">
                          ${Math.round(m.costUsd).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </HubPanel>

          {/* Unified All Limits & Credits Ledger (one view for every paid/capped service) */}
          <HubPanel
            className="xl:col-span-2"
            title="All limits, credits & caps"
            subtitle={
              budget?.available
                ? `${budget.entries?.length ?? 0} tracked · updated ${budget.detroitTime ?? "—"} · self-cost ${budget.selfCost ? `${budget.selfCost.cpuMs} ms CPU, $${budget.selfCost.usd.toFixed(2)}` : "—"}`
                : "Everything Jon pays for or has a limit on — run `bun tools/usage.ts budget` to refresh"
            }
          >
            {!budget?.available || !budget.entries?.length ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                {budget?.error ?? "Budget ledger not loaded yet."}
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2 md:hidden">
                  {budget.entries.map((entry) => {
                    const val =
                      entry.remaining == null
                        ? "unknown"
                        : entry.unit === "$"
                          ? `$${entry.remaining.toFixed(2)}${entry.total != null ? ` / $${entry.total.toFixed(2)}` : ""}`
                          : entry.unit === "%"
                            ? `${entry.remaining.toFixed(0)}% left`
                            : entry.unit === "GB" && entry.used != null && entry.total != null
                              ? `${entry.used.toFixed(1)} GB (${entry.total} GB free)`
                              : `${entry.remaining.toLocaleString("en-US")}${entry.total != null ? ` / ${entry.total.toLocaleString("en-US")}` : ""} ${entry.unit}`;
                    const age =
                      entry.ageSec == null
                        ? "no read"
                        : entry.ageSec < 90
                          ? "live"
                          : entry.ageSec < 3600
                            ? `${Math.round(entry.ageSec / 60)}m`
                            : entry.ageSec < 48 * 3600
                              ? `${(entry.ageSec / 3600).toFixed(1)}h`
                              : `${(entry.ageSec / 86_400).toFixed(1)}d`;
                    const zeroTone: HubTone =
                      entry.atZero === "charges-real-money"
                        ? (entry.cashChargedUsd ?? 0) > 0
                          ? "err"
                          : "warn"
                        : entry.atZero === "stops"
                          ? "ok"
                          : "muted";
                    return (
                      <div
                        key={entry.id}
                        className="rounded-lg border border-border/60 bg-muted/20 p-2.5 text-[12px]"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-medium text-foreground">{entry.name}</div>
                          <div className="shrink-0 text-right tabular-nums">
                            <div>{val}</div>
                            {(entry.cashChargedUsd ?? 0) > 0 ? (
                              <HubBadge tone="err">
                                Cash ${entry.cashChargedUsd!.toFixed(2)}
                              </HubBadge>
                            ) : null}
                          </div>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span>{entry.cadenceLabel}</span>
                          <span>·</span>
                          <span>{entry.runOutLabel}</span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                          <HubBadge tone={zeroTone}>
                            {entry.atZero === "charges-real-money"
                              ? "Charges money"
                              : entry.atZero === "stops"
                                ? "Stops"
                                : entry.atZero === "slows"
                                  ? "Slows"
                                  : "Unknown"}
                          </HubBadge>
                          <span className="truncate text-muted-foreground">
                            {age}
                            {entry.stale ? " · Stale" : ""}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full min-w-[680px] text-left text-[12px]">
                    <thead>
                      <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                        <th className="py-1.5 pr-3">Service</th>
                        <th className="py-1.5 px-2">Left / total</th>
                        <th className="py-1.5 px-2">Resets / expires</th>
                        <th className="py-1.5 px-2">Run-out</th>
                        <th className="py-1.5 px-2">At zero</th>
                        <th className="py-1.5 pl-2">Source & age</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50 tabular-nums">
                      {budget.entries.map((entry) => {
                        const val =
                          entry.remaining == null
                            ? "unknown"
                            : entry.unit === "$"
                              ? `$${entry.remaining.toFixed(2)}${entry.total != null ? ` / $${entry.total.toFixed(2)}` : ""}`
                              : entry.unit === "%"
                                ? `${entry.remaining.toFixed(0)}% left`
                                : entry.unit === "GB" && entry.used != null && entry.total != null
                                  ? `${entry.used.toFixed(1)} GB (${entry.total} GB free)`
                                  : `${entry.remaining.toLocaleString("en-US")}${entry.total != null ? ` / ${entry.total.toLocaleString("en-US")}` : ""} ${entry.unit}`;
                        const age =
                          entry.ageSec == null
                            ? "no read"
                            : entry.ageSec < 90
                              ? "live"
                              : entry.ageSec < 3600
                                ? `${Math.round(entry.ageSec / 60)}m`
                                : entry.ageSec < 48 * 3600
                                  ? `${(entry.ageSec / 3600).toFixed(1)}h`
                                  : `${(entry.ageSec / 86_400).toFixed(1)}d`;
                        const zeroTone: HubTone =
                          entry.atZero === "charges-real-money"
                            ? (entry.cashChargedUsd ?? 0) > 0
                              ? "err"
                              : "warn"
                            : entry.atZero === "stops"
                              ? "ok"
                              : "muted";
                        return (
                          <tr key={entry.id} className="align-top hover:bg-muted/40">
                            <td className="py-2 pr-3">
                              <div className="font-medium text-foreground">{entry.name}</div>
                              {entry.comingChanges?.length ? (
                                <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                                  {entry.comingChanges
                                    .map((c) => `${c.label}: ${c.runOutLabel}`)
                                    .join(" · ")}
                                </div>
                              ) : null}
                              {entry.unknownWhy ? (
                                <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                                  {entry.unknownWhy}
                                </div>
                              ) : null}
                            </td>
                            <td className="whitespace-nowrap py-2 px-2">
                              <div>{val}</div>
                              {(entry.cashChargedUsd ?? 0) > 0 ? (
                                <HubBadge tone="err">
                                  Cash ${entry.cashChargedUsd!.toFixed(2)}
                                </HubBadge>
                              ) : null}
                            </td>
                            <td className="py-2 px-2 text-muted-foreground">
                              {entry.cadenceLabel}
                            </td>
                            <td className="whitespace-nowrap py-2 px-2">{entry.runOutLabel}</td>
                            <td className="whitespace-nowrap py-2 px-2">
                              <HubBadge tone={zeroTone}>
                                {entry.atZero === "charges-real-money"
                                  ? "Charges money"
                                  : entry.atZero === "stops"
                                    ? "Stops"
                                    : entry.atZero === "slows"
                                      ? "Slows"
                                      : "Unknown"}
                              </HubBadge>
                            </td>
                            <td className="py-2 pl-2 text-[11px] text-muted-foreground">
                              <div className="max-w-[210px] truncate" title={entry.source}>
                                {entry.source}
                              </div>
                              <div className="flex items-center gap-1.5">
                                <span>{age}</span>
                                {entry.stale ? <HubBadge tone="warn">Stale</HubBadge> : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </HubPanel>

          {/* Per-project agent activity & waste breakdown (moved out of Analytics) */}
          <HubPanel
            className="xl:col-span-2"
            title={`Agent output & spend by project (${days}d)`}
            subtitle="Which projects are consuming agent time, commands, and retries"
          >
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-1.5 pr-2">Project</th>
                      <th className="py-1.5 px-2 text-right">Threads</th>
                      <th className="py-1.5 px-2 text-right">Wall time</th>
                      <th className="py-1.5 px-2 text-right">Fail %</th>
                      <th className="py-1.5 pl-2 text-right">Share</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50 tabular-nums">
                    {projectBudgets.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-4 text-center text-xs text-muted-foreground">
                          No project budget breakdown in this window yet.
                        </td>
                      </tr>
                    ) : (
                      projectBudgets.slice(0, 10).map((b) => (
                        <tr key={b.projectId ?? b.projectTitle} className="hover:bg-muted/40">
                          <td className="py-1.5 pr-2 font-medium text-foreground">
                            {b.projectTitle}
                          </td>
                          <td className="py-1.5 px-2 text-right text-muted-foreground">
                            {b.threads}
                          </td>
                          <td className="py-1.5 px-2 text-right">{fmtMs(b.totalMs)}</td>
                          <td
                            className={`py-1.5 px-2 text-right font-medium ${
                              b.failPct >= 15
                                ? "text-destructive"
                                : b.failPct >= 8
                                  ? "text-amber-600 dark:text-amber-400"
                                  : "text-muted-foreground"
                            }`}
                          >
                            {b.failPct.toFixed(1)}%
                          </td>
                          <td className="py-1.5 pl-2 text-right">
                            <HubBadge
                              tone={
                                b.status === "hot"
                                  ? "err"
                                  : b.status === "watch"
                                    ? "warn"
                                    : "neutral"
                              }
                            >
                              {Math.round(b.sharePct)}%
                            </HubBadge>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <div className="overflow-x-auto">
                <div className="mb-1.5 text-[11.5px] font-medium text-muted-foreground">
                  Model reliability &amp; cost per thread
                </div>
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-1.5 pr-2">Model</th>
                      <th className="py-1.5 px-2 text-right">Threads</th>
                      <th className="py-1.5 px-2 text-right">Attempt fail</th>
                      <th className="py-1.5 px-2 text-right">Final fail</th>
                      <th className="py-1.5 pl-2 text-right">$/thread</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50 tabular-nums">
                    {modelReliability.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-4 text-center text-xs text-muted-foreground">
                          No model reliability rows in this window yet.
                        </td>
                      </tr>
                    ) : (
                      modelReliability.slice(0, 8).map((r) => (
                        <tr key={`${r.provider}:${r.model}`} className="hover:bg-muted/40">
                          <td className="max-w-[180px] truncate py-1.5 pr-2 font-medium text-foreground">
                            {r.model}
                          </td>
                          <td className="py-1.5 px-2 text-right text-muted-foreground">
                            {r.threads}
                          </td>
                          <td className="py-1.5 px-2 text-right">{r.attemptFailPct.toFixed(1)}%</td>
                          <td className="py-1.5 px-2 text-right text-muted-foreground">
                            {r.finalFailPct.toFixed(1)}%
                          </td>
                          <td className="py-1.5 pl-2 text-right">${r.costPerThread.toFixed(2)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </HubPanel>
        </div>
      ) : null}

      {tab === "ettin" ? (
        <div className="flex flex-col gap-3.5">
          <HubPanel
            title="Ettin brain status"
            subtitle={
              ettinStatus?.health.ok
                ? `${ettinStatus.health.modelVersion ?? ettinStatus.health.model ?? "ettin"} · ${ettinStatus.health.catalogVectors ?? 0} catalog vectors · ${ettinStatus.health.memoryDescriptions ?? 0} memory entries · ${ettinStatus.health.telemetryPending ?? 0} pending / ${ettinStatus.health.telemetryDropped ?? 0} dropped`
                : ettinStatus?.health.error ||
                  "Live daemon offline — showing telemetry.sqlite history"
            }
            right={
              <HubButton onClick={() => void navigate({ to: "/ettin" })}>
                <BrainCircuitIcon className="mr-1 inline size-3.5" />
                Open full Ettin page
                <ArrowUpRightIcon className="ml-0.5 inline size-3.5" />
              </HubButton>
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <HubBadge tone={ettinOnline ? "ok" : "err"}>
                {ettinOnline ? "Daemon online" : "Daemon offline"}
              </HubBadge>
              {HEAD_LABELS.map((h) => {
                const ok = Boolean(ettinStatus?.health.heads[h.key]);
                return (
                  <HubBadge key={h.key} tone={ok ? "ok" : "neutral"}>
                    {h.label}: {ok ? "Ready" : "—"}
                  </HubBadge>
                );
              })}
            </div>
          </HubPanel>

          <HubPanel
            title="Ettin live routing & thought telemetry"
            subtitle="Trained encoder decisions from telemetry.sqlite (last 24h complexity, drift + recent routed delegates)"
          >
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div className="flex flex-col gap-3">
                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                    24h task complexity
                  </div>
                  {effectiveRouting?.complexityCounts.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {effectiveRouting.complexityCounts.map((c) => (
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
                    24h friction &amp; drift tags
                  </div>
                  {effectiveRouting?.driftCounts.length ? (
                    <div className="flex flex-col gap-1.5">
                      {effectiveRouting.driftCounts.map((d) => {
                        const max = Math.max(
                          ...effectiveRouting.driftCounts.map((x) => x.count),
                          1,
                        );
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
                      No drift flags recorded in the last 24h.
                    </div>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto lg:col-span-2">
                <div className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                  Recent Ettin-routed delegates
                </div>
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
                    {(effectiveRouting?.recentRoutes ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-4 text-center text-xs text-muted-foreground">
                          No hook-routed delegates logged yet — next auto-routed delegate will
                          appear here.
                        </td>
                      </tr>
                    ) : (
                      effectiveRouting!.recentRoutes.slice(0, 15).map((r) => (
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
                            <HubBadge tone={r.task_complexity === "high" ? "warn" : "neutral"}>
                              {r.task_complexity ?? "—"}
                            </HubBadge>
                          </td>
                          <td
                            className="max-w-[280px] truncate py-1.5 pl-2 text-muted-foreground"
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
      ) : null}

      {tab === "agents" ? (
        <div className="flex flex-col gap-3.5">
          <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
            {/* Real tool reliability (filtered) */}
            <HubPanel
              title="Command & tool bottlenecks"
              subtitle="Real commands and tools sorted by total wall time"
            >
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
                      const fp =
                        t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
                      return (
                        <tr key={t.name} className="hover:bg-muted/40">
                          <td
                            className="max-w-[200px] truncate py-2 pr-2 font-mono text-[12px]"
                            title={t.name}
                          >
                            {t.name}
                          </td>
                          <td className="py-2 px-2 text-right">{fmtCompact(t.count)}</td>
                          <td
                            className={`py-2 px-2 text-right font-medium ${
                              fp >= 15
                                ? "text-destructive"
                                : fp >= 5
                                  ? "text-amber-600 dark:text-amber-400"
                                  : "text-muted-foreground"
                            }`}
                          >
                            {fp}%
                          </td>
                          <td className="py-2 px-2 text-right text-muted-foreground">
                            {fmtMs(t.p95Ms)}
                          </td>
                          <td className="py-2 pl-2 text-right">{fmtMs(t.totalMs)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </HubPanel>

            {/* Top actionable optimization leads */}
            <HubPanel
              title="Top friction & waste patterns"
              subtitle="Highest-impact recurring loops and stalls"
            >
              <div className="flex flex-col gap-2.5">
                {(insights?.leads ?? []).slice(0, 6).map((l, idx) => (
                  <div
                    key={idx}
                    className="flex items-start justify-between gap-3 border-b border-border/50 pb-2 last:border-b-0 last:pb-0"
                  >
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-foreground">{l.title}</div>
                      <div
                        className="truncate text-[11.5px] text-muted-foreground"
                        title={l.evidence}
                      >
                        {l.evidence}
                      </div>
                    </div>
                    <HubBadge tone={l.severity === "high" ? "err" : "warn"}>
                      {l.occurrences}×
                    </HubBadge>
                  </div>
                ))}
                {(insights?.leads ?? []).length === 0 ? (
                  <div className="py-4 text-center text-xs text-muted-foreground">
                    No recurring friction leads detected in this window.
                  </div>
                ) : null}
              </div>
            </HubPanel>
          </div>

          {repeatedLoops.length > 0 ? (
            <HubPanel
              title="Repeated command loops"
              subtitle="Click any loop to jump straight to the thread"
            >
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                      <th className="py-1.5 pr-2">Project · Thread</th>
                      <th className="py-1.5 px-2">Command</th>
                      <th className="py-1.5 px-2 text-right">Repeats</th>
                      <th className="py-1.5 pl-2 text-right">Wall time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50 tabular-nums">
                    {repeatedLoops.slice(0, 8).map((lp, idx) => (
                      <tr
                        key={`${lp.threadId}-${idx}`}
                        onClick={() => openThread(lp.threadId)}
                        className="cursor-pointer hover:bg-muted/40"
                      >
                        <td className="max-w-[220px] truncate py-1.5 pr-2">
                          <span className="font-medium text-foreground">{lp.projectTitle}</span>
                          <span className="text-muted-foreground"> · {lp.threadTitle}</span>
                        </td>
                        <td
                          className="max-w-[400px] truncate py-1.5 px-2 font-mono text-[11.5px] text-muted-foreground"
                          title={lp.command}
                        >
                          {lp.command}
                        </td>
                        <td className="py-1.5 px-2 text-right">
                          <HubBadge tone="warn">{lp.count}×</HubBadge>
                        </td>
                        <td className="py-1.5 pl-2 text-right">{fmtMs(lp.totalMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </HubPanel>
          ) : null}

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
                  <input
                    type="checkbox"
                    checked={outliersOnly}
                    onChange={(e) => setOutliersOnly(e.target.checked)}
                  />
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
                    const isFail =
                      r.status === "failed" || (r.exitCode !== null && r.exitCode !== 0);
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
                        <td
                          className="max-w-[420px] truncate py-2 px-2 font-mono text-[11.5px] text-muted-foreground"
                          title={detail}
                        >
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
      ) : null}
    </HubPage>
  );
}
