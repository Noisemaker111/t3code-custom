import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  HubBadge,
  HubButton,
  HubDateRangePill,
  HubKpiCard,
  HubMultiLineChart,
  HubPage,
  HubPanel,
  HubSegmented,
  HubShareBar,
  HubSparkline,
} from "./ui";
import {
  SERIES_COLORS,
  fmtBytes,
  fmtCompact,
  fmtDetroit,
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

  const loadAll = useCallback((d: number) => {
    void hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}`).then(setSitesData).catch(() => {});
    void hubGet<DatabuddySummary>(`/api/telemetry/databuddy?days=${d}`).then(setDatabuddy).catch(() => {});
    void hubGet<TokenHistoryResponse>("/api/tokens/history?days=30").then(setHistory).catch(() => {});
    void hubGet<InsightsReport>(`/api/tokens/insights?days=${Math.min(d, 7)}`).then(setInsights).catch(() => {});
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
  const series = sites.slice(0, 10).map((s, idx) => {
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
  const topSite = sites[0];
  const peakDayReq = Math.max(...(sitesData?.dailyCombined ?? []).map((d) => d.requests), 0);

  const handleSaveDatabuddy = async (e: FormEvent) => {
    e.preventDefault();
    const payload: Record<string, unknown> = {};
    if (apiKey.trim()) payload.apiKey = apiKey.trim();
    if (extraDomain.trim() && extraSiteId.trim()) {
      payload.addSite = {
        id: extraSiteId.trim(),
        domain: extraDomain.trim(),
        label: extraDomain.trim(),
        source: "manual",
      };
    }
    await hubPost("/api/config/databuddy", payload);
    setApiKey("");
    setExtraDomain("");
    setExtraSiteId("");
    setShowDbForm(false);
    setStatusNote("Saved Databuddy settings locally.");
    void loadAll(days);
  };

  const exportReports = () => {
    const blob = new Blob([JSON.stringify({ sitesData, databuddy, history }, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `analytics-${days}d-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <HubPage
      title="Analytics"
      subtitle="Global Cross-Project Insights"
      headerRight={
        <>
          <HubDateRangePill days={days} />
          <HubSegmented
            value={days}
            onChange={setDays}
            options={[
              { value: 7, label: "7d" },
              { value: 14, label: "14d" },
              { value: 30, label: "30d" },
            ]}
          />
          <HubButton onClick={() => setShowDbForm((v) => !v)}>
            {databuddy?.configured ? "Databuddy" : "Connect Databuddy"}
          </HubButton>
          <HubButton onClick={exportReports}>Export Reports</HubButton>
        </>
      }
      statusLeft={`${sites.length} sites analyzed · ${fmtCompact(totals.pageViews)} pageviews · ${fmtCompact(histTokens)} tokens (30d)`}
      statusRight={`Detroit: ${fmtDetroit(sitesData?.fetchedAt ?? new Date().toISOString())}`}
    >
      {statusNote ? (
        <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground">
          {statusNote}
        </div>
      ) : null}

      {showDbForm ? (
        <form
          onSubmit={(e) => void handleSaveDatabuddy(e)}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3.5 text-xs"
        >
          <div className="w-full text-muted-foreground">
            Saved locally to ~/.t3/customize-hub.json (never committed). BTG Gutters (c8c135f7-beb6-41d5-9118-a204fd0ba204) is pre-wired.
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
          <button type="submit" className="rounded-md bg-[#d9480f] px-3 py-1.5 font-medium text-white">
            Save &amp; sync
          </button>
        </form>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <HubKpiCard
          label="Web Sites & Traffic"
          value={fmtCompact(totals.pageViews)}
          unit="Pageviews"
          sub={`${fmtCompact(totals.uniques)} Unique Visitors · Top: ${topSite?.domain ?? "—"}`}
        />
        <HubKpiCard
          label="Databuddy & Conversions"
          value={
            databuddy?.configured
              ? fmtCompact(dbReady.reduce((a, m) => a + (m.visitors ?? 0), 0))
              : `${databuddy?.sites.length ?? 1} Site`
          }
          unit={databuddy?.configured ? "Visitors" : "Wired"}
          right={!databuddy?.configured ? <HubBadge tone="warn">Key needed</HubBadge> : undefined}
          sub={
            databuddy?.configured
              ? `${dbReady.length} active Databuddy websites`
              : "btggutters.com wired; add key for funnel events"
          }
          onClick={() => setShowDbForm((v) => !v)}
        />
        <HubKpiCard
          label="Edge Bandwidth & Cache"
          value={fmtBytes(totals.bytes)}
          unit="Total"
          sub={`${fmtCompact(totals.requests)} Requests · ${avgCache}% Avg Cache · ${fmtCompact(totals.threats)} Threats`}
        />
        <HubKpiCard
          label="Agent & Token Analytics"
          value={fmtCompact(histTokens)}
          unit="Tokens (30d)"
          sub={`$${fmtCompact(histCost)} Est. Cost · ${insights ? `${fmtCompact(insights.totals.commands + insights.totals.toolCalls)} Tool Calls` : ""}`}
        />
      </div>

      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        <HubPanel
          title={`Historical Multi-Site Analytics Trend (${days}-Day Aggregate)`}
          right={
            <HubSegmented
              value={metric}
              onChange={setMetric}
              options={[
                { value: "pageViews", label: "Pageviews" },
                { value: "requests", label: "Requests" },
                { value: "uniques", label: "Uniques" },
                { value: "bytes", label: "Bandwidth" },
                { value: "errors", label: "Errors" },
              ]}
            />
          }
          className="lg:col-span-8"
        >
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]">
            {sites.slice(0, 10).map((s, idx) => (
              <span key={s.domain} className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-2 rounded-full" style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }} />
                {s.domain}
              </span>
            ))}
          </div>
          <HubMultiLineChart
            labels={labels}
            series={series}
            height={240}
            formatY={metric === "bytes" ? fmtBytes : fmtCompact}
            calloutVariant="peak"
            calloutTitle="PEAK ACTIVITY"
            calloutDetail={(pk) => `${pk.series} · ${pk.label}`}
          />
        </HubPanel>

        <HubPanel
          title="Category & Resource Analytics Breakdown"
          subtitle="Cross-site traffic shares & efficiency"
          className="lg:col-span-4"
        >
          <div className="text-[11.5px] font-semibold text-foreground">Top Site Traffic Shares ({days}d)</div>
          <div className="flex flex-col gap-2">
            {sites.slice(0, 5).map((s, idx) => {
              const pct = Math.round((s.pageViews / totalPv) * 1000) / 10;
              return (
                <HubShareBar
                  key={s.zoneId}
                  label={s.domain}
                  detail={`${fmtCompact(s.uniques)} uniq`}
                  pct={pct}
                  color={SERIES_COLORS[idx % SERIES_COLORS.length]!}
                  rightText={`${pct}%`}
                />
              );
            })}
          </div>

          <div className="mt-1 border-t border-border/70 pt-2.5 text-[11.5px] font-semibold text-foreground">
            Peak Usage &amp; Efficiency Metrics
          </div>
          <div className="flex flex-col gap-2">
            <HubShareBar
              label="Peak Day Edge"
              pct={82}
              color="#2563eb"
              rightText={fmtCompact(peakDayReq)}
            />
            <HubShareBar
              label="Edge Cache Ratio"
              pct={avgCache}
              color="#0d9488"
              rightText={`${avgCache}%`}
            />
            <HubShareBar
              label="Total Egress"
              pct={70}
              color="#d97706"
              rightText={fmtBytes(totals.bytes)}
            />
            <HubShareBar
              label="30d Model Spend"
              pct={88}
              color="#d9480f"
              rightText={`$${fmtCompact(histCost)}`}
            />
          </div>
        </HubPanel>
      </div>

      <HubPanel
        title="Cross-Site Analytics Matrix (All Domains)"
        subtitle={`Sorted by pageviews over the last ${days} days`}
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                <th className="px-2.5 py-2 font-semibold">Site / Domain</th>
                <th className="px-2.5 py-2 font-semibold">Source</th>
                <th className="px-2.5 py-2 text-right font-semibold">{days}d Pageviews</th>
                <th className="px-2.5 py-2 text-right font-semibold">Uniques</th>
                <th className="px-2.5 py-2 text-right font-semibold">Requests</th>
                <th className="px-2.5 py-2 text-right font-semibold">Bandwidth</th>
                <th className="px-2.5 py-2 text-right font-semibold">Cache %</th>
                <th className="px-2.5 py-2 text-right font-semibold">Error %</th>
                <th className="px-2.5 py-2 font-semibold">{days}d Trend</th>
                <th className="px-2.5 py-2 font-semibold">Highlight</th>
              </tr>
            </thead>
            <tbody>
              {sites.map((s, idx) => {
                const sharePct = Math.round((s.pageViews / totalPv) * 1000) / 10;
                return (
                  <tr key={s.zoneId} className="border-b border-border/60 last:border-0 hover:bg-muted/35">
                    <td className="px-2.5 py-2 font-semibold text-foreground">{s.domain}</td>
                    <td className="px-2.5 py-2">
                      {s.databuddyWebsiteId ? (
                        <HubBadge tone="info">Databuddy + CF</HubBadge>
                      ) : (
                        <span className="text-muted-foreground">Cloudflare</span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums font-medium">{fmtCompact(s.pageViews)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.uniques)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.requests)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtBytes(s.bytes)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{s.cacheRatio.toFixed(1)}%</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{s.errorRatePct.toFixed(1)}%</td>
                    <td className="px-2.5 py-2">
                      <HubSparkline
                        values={s.daily.map((d) => d.pageViews)}
                        color={SERIES_COLORS[idx % SERIES_COLORS.length]}
                      />
                    </td>
                    <td className="px-2.5 py-2 text-muted-foreground">
                      {sharePct >= 1 ? `${sharePct}% of portfolio views` : s.threats > 0 ? `${s.threats} threats blocked` : `${fmtCompact(s.requests)} edge hits`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </HubPanel>
    </HubPage>
  );
}
