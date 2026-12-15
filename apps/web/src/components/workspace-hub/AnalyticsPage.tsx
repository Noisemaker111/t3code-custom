import { useCallback, useEffect, useState, type FormEvent } from "react";
import { isElectron } from "../../env";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { MultiLineSvg, SparklineSvg } from "./HubCharts";
import {
  SERIES_COLORS,
  fmtBytes,
  fmtCompact,
  hubGet,
  hubPost,
  type CloudflareSitesResponse,
  type DatabuddySummary,
  type InsightsReport,
  type TokenHistoryResponse,
} from "./hubApi";

type AnalyticsMetric = "pageViews" | "requests" | "uniques" | "bytes" | "errors";

export function AnalyticsPage() {
  const [days, setDays] = useState(7);
  const [metric, setMetric] = useState<AnalyticsMetric>("pageViews");
  const [sitesData, setSitesData] = useState<CloudflareSitesResponse | null>(null);
  const [databuddy, setDatabuddy] = useState<DatabuddySummary | null>(null);
  const [history, setHistory] = useState<TokenHistoryResponse | null>(null);
  const [insights, setInsights] = useState<InsightsReport | null>(null);
  const [showDbForm, setShowDbForm] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [extraDomain, setExtraDomain] = useState("");
  const [extraSiteId, setExtraSiteId] = useState("");
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const loadAll = useCallback(async (d: number) => {
    const [sRes, dbRes, hRes, iRes] = await Promise.allSettled([
      hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}`),
      hubGet<DatabuddySummary>(`/api/telemetry/databuddy?days=${d}`),
      hubGet<TokenHistoryResponse>("/api/tokens/history?days=30"),
      hubGet<InsightsReport>(`/api/tokens/insights?days=${Math.min(d, 7)}`),
    ]);
    if (sRes.status === "fulfilled") setSitesData(sRes.value);
    if (dbRes.status === "fulfilled") setDatabuddy(dbRes.value);
    if (hRes.status === "fulfilled") setHistory(hRes.value);
    if (iRes.status === "fulfilled") setInsights(iRes.value);
  }, []);

  useEffect(() => {
    void loadAll(days);
  }, [days, loadAll]);

  const sites = sitesData?.sites ?? [];
  const totals = sitesData?.totals ?? {
    requests: 0,
    pageViews: 0,
    uniques: 0,
    bytes: 0,
    threats: 0,
    status4xx: 0,
    status5xx: 0,
  };
  const labels = (sitesData?.dailyCombined ?? []).map((d) => d.date);
  const series = sites.slice(0, 8).map((s, idx) => {
    const byDate = new Map(
      s.daily.map((d) => [d.date, metric === "errors" ? d.status4xx + d.status5xx : d[metric]]),
    );
    return {
      name: s.domain,
      color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
      values: labels.map((lb) => byDate.get(lb) ?? 0),
    };
  });

  const histTokens = (history?.byDay ?? []).reduce((a, d) => a + d.totalTokens, 0);
  const histCost = (history?.byDay ?? []).reduce((a, d) => a + d.costUsd, 0);
  const avgCache =
    sites.length > 0 ? Math.round((sites.reduce((a, s) => a + s.cacheRatio, 0) / sites.length) * 10) / 10 : 0;
  const dbReady = (databuddy?.metrics ?? []).filter((m) => m.ok);
  const totalPv = Math.max(1, totals.pageViews);

  const handleSaveDatabuddy = async (e: FormEvent) => {
    e.preventDefault();
    const payload: Record<string, unknown> = {};
    if (apiKey.trim()) payload.apiKey = apiKey.trim();
    if (extraDomain.trim() && extraSiteId.trim()) {
      payload.addSite = { id: extraSiteId.trim(), domain: extraDomain.trim(), label: extraDomain.trim(), source: "manual" };
    }
    await hubPost("/api/config/databuddy", payload);
    setApiKey("");
    setExtraDomain("");
    setExtraSiteId("");
    setShowDbForm(false);
    setStatusNote("Saved Databuddy settings locally.");
    void loadAll(days);
  };

  return (
    <SidebarInset className="flex h-full min-h-0 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold text-foreground">Analytics</span>
          <span className="text-muted-foreground">/</span>
          <span className="text-muted-foreground">Cross-site traffic, Databuddy events, and project output</span>
        </div>
        <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs">
            {[7, 14, 30].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDays(d)}
                className={`rounded px-2 py-0.5 font-medium ${
                  days === d ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {d}d
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setShowDbForm((v) => !v)}
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
          >
            {databuddy?.configured ? "Databuddy settings" : "Connect Databuddy key"}
          </button>
          <button
            type="button"
            onClick={() => void loadAll(days)}
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
          >
            Refresh
          </button>
        </div>
      </WorkspacePageHeader>

      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-4">
          {statusNote ? (
            <div className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-foreground">
              {statusNote}
            </div>
          ) : null}

          {showDbForm ? (
            <form
              onSubmit={(e) => void handleSaveDatabuddy(e)}
              className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3.5 text-xs"
            >
              <div className="w-full text-muted-foreground">
                Saved to ~/.t3/customize-hub.json (local only). BTG Gutters (c8c135f7-beb6-41d5-9118-a204fd0ba204) is pre-wired.
              </div>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="DATABUDDY_API_KEY"
                className="min-w-52 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              />
              <input
                type="text"
                value={extraDomain}
                onChange={(e) => setExtraDomain(e.target.value)}
                placeholder="Extra domain (optional)"
                className="min-w-44 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              />
              <input
                type="text"
                value={extraSiteId}
                onChange={(e) => setExtraSiteId(e.target.value)}
                placeholder="Website ID (optional)"
                className="min-w-52 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              />
              <button
                type="submit"
                className="rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground"
              >
                Save &amp; sync
              </button>
            </form>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Web sites &amp; traffic ({days}d)</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">{fmtCompact(totals.pageViews)}</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {fmtCompact(totals.uniques)} uniques · {fmtCompact(totals.requests)} reqs
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>Databuddy product events</span>
                {!databuddy?.configured ? (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    Key needed
                  </span>
                ) : null}
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">
                {databuddy?.configured
                  ? fmtCompact(dbReady.reduce((a, m) => a + (m.visitors ?? 0), 0))
                  : `${databuddy?.sites.length ?? 1} site`}
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {databuddy?.configured
                  ? `${dbReady.length} connected Databuddy websites`
                  : "BTG Gutters detected in repo; add key for events"}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Bandwidth &amp; edge cache</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">{fmtBytes(totals.bytes)}</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                Avg cache {avgCache}% · {fmtCompact(totals.threats)} threats blocked
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-3.5">
              <div className="text-xs font-medium text-muted-foreground">Agent &amp; token output (30d)</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-foreground">{fmtCompact(histTokens)}</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                Est. ${histCost.toFixed(0)} · {insights ? `${fmtCompact(insights.totals.commands + insights.totals.toolCalls)} calls` : ""}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Historical multi-site trend ({days}d)</h2>
                  <p className="text-xs text-muted-foreground">Top active domains across Cloudflare edge</p>
                </div>
                <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs">
                  {(
                    [
                      ["pageViews", "Pageviews"],
                      ["requests", "Requests"],
                      ["uniques", "Uniques"],
                      ["bytes", "Bandwidth"],
                      ["errors", "Errors"],
                    ] as const
                  ).map(([k, lb]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setMetric(k)}
                      className={`rounded px-2 py-0.5 font-medium ${
                        metric === k ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {lb}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {sites.slice(0, 8).map((s, idx) => (
                  <span key={s.domain} className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span className="size-2 rounded-full" style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }} />
                    {s.domain}
                  </span>
                ))}
              </div>

              <MultiLineSvg
                labels={labels}
                series={series}
                height={226}
                formatY={metric === "bytes" ? fmtBytes : fmtCompact}
                peakTitle="Peak activity"
              />
            </section>

            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:col-span-4">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Traffic share breakdown</h2>
                <p className="text-xs text-muted-foreground">Share of total pageviews across domains</p>
              </div>
              <div className="flex flex-col gap-2.5">
                {sites.slice(0, 7).map((s, idx) => {
                  const pct = Math.min(100, Math.round((s.pageViews / totalPv) * 1000) / 10);
                  return (
                    <div key={s.zoneId} className="flex flex-col gap-1">
                      <div className="flex justify-between text-xs">
                        <span className="truncate font-medium text-foreground">{s.domain}</span>
                        <span className="tabular-nums text-muted-foreground">
                          {fmtCompact(s.pageViews)} · {pct}%
                        </span>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${Math.max(pct, 2)}%`, background: SERIES_COLORS[idx % SERIES_COLORS.length] }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>

          <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Cross-site analytics matrix</h2>
              <p className="text-xs text-muted-foreground">Sorted by pageviews over the last {days} days</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="px-2.5 py-2 font-semibold">Site</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Pageviews</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Uniques</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Requests</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Bandwidth</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Cache %</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Error %</th>
                    <th className="px-2.5 py-2 font-semibold">Trend</th>
                    <th className="px-2.5 py-2 font-semibold">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {sites.map((s, idx) => (
                    <tr key={s.zoneId} className="border-b border-border/60 last:border-0 hover:bg-muted/30">
                      <td className="px-2.5 py-2 font-medium text-foreground">{s.domain}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.pageViews)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.uniques)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.requests)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{fmtBytes(s.bytes)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{s.cacheRatio.toFixed(1)}%</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{s.errorRatePct.toFixed(1)}%</td>
                      <td className="px-2.5 py-2">
                        <SparklineSvg
                          values={s.daily.map((d) => d.pageViews)}
                          color={SERIES_COLORS[idx % SERIES_COLORS.length]}
                        />
                      </td>
                      <td className="px-2.5 py-2">
                        {s.databuddyWebsiteId ? (
                          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                            Databuddy + CF
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Cloudflare</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </SidebarInset>
  );
}
