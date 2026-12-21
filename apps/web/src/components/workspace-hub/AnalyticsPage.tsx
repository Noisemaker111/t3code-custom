import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, Copy, SlidersHorizontal } from "lucide-react";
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
  type HubTone,
} from "./ui";
import {
  SERIES_COLORS,
  fmtBytes,
  fmtCompact,
  fmtDetroit,
  hubGet,
  hubPeek,
  hubPost,
  prefetchHubBootstrap,
  type CloudflareSitesResponse,
  type DatabuddySummary,
  type InsightsReport,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
  type TokenHistoryResponse,
} from "./hubApi";
import { PromptCopyDrawer, buildProjectPrompt, copyTextToClipboard } from "./PromptCopyDrawer";

type AnalyticsMetric = "pageViews" | "requests" | "uniques" | "bytes" | "errors";
type ProjectCoverageFilter = "all" | "missing" | "wired";

function analyticsSourceMeta(p: ProjectSourceAudit): { label: string; tone: HubTone } {
  if (p.analytics.provider === "databuddy") {
    return {
      label: p.cloudflare.connected ? "Databuddy + CF" : "Databuddy",
      tone: "info",
    };
  }
  if (p.analytics.provider === "posthog") {
    return { label: "PostHog", tone: "info" };
  }
  if (p.analytics.provider === "ga") {
    return { label: "Google Analytics", tone: "neutral" };
  }
  if (p.analytics.provider === "cloudflare" || p.cloudflare.connected) {
    return { label: "Cloudflare", tone: "ok" };
  }
  return { label: "Not wired", tone: "warn" };
}

export function AnalyticsPage() {
  const [days, setDays] = useState(7);
  const [metric, setMetric] = useState<AnalyticsMetric>("pageViews");
  const [coverageFilter, setCoverageFilter] = useState<ProjectCoverageFilter>("all");

  const [sitesData, setSitesData] = useState<CloudflareSitesResponse | null>(() =>
    hubPeek<CloudflareSitesResponse>("/api/telemetry/sites?days=7"),
  );
  const [databuddy, setDatabuddy] = useState<DatabuddySummary | null>(
    () =>
      hubPeek<DatabuddySummary>("/api/analytics/databuddy?days=7") ??
      hubPeek<DatabuddySummary>("/api/telemetry/databuddy?days=7"),
  );
  const [history, setHistory] = useState<TokenHistoryResponse | null>(
    () =>
      hubPeek<TokenHistoryResponse>("/api/tokens/history") ??
      hubPeek<TokenHistoryResponse>("/api/tokens/history?days=30"),
  );
  const [insights, setInsights] = useState<InsightsReport | null>(() =>
    hubPeek<InsightsReport>("/api/tokens/insights?days=3"),
  );
  const [projectsAudit, setProjectsAudit] = useState<ProjectsAuditResponse | null>(() =>
    hubPeek<ProjectsAuditResponse>("/api/projects/audit"),
  );

  const [showDbForm, setShowDbForm] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [extraDomain, setExtraDomain] = useState("");
  const [extraSiteId, setExtraSiteId] = useState("");
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [copiedProjectSlug, setCopiedProjectSlug] = useState<string | null>(null);
  const [drawerProject, setDrawerProject] = useState<ProjectSourceAudit | null>(null);

  const loadAll = useCallback((d: number, force = false) => {
    const rf = force ? "&refresh=1" : "";
    const rfq = force ? "?refresh=1" : "";

    const cachedSites = hubPeek<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}`);
    if (cachedSites) setSitesData(cachedSites);

    void hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}${rf}`, { force })
      .then(setSitesData)
      .catch(() => {});

    void hubGet<DatabuddySummary>(`/api/analytics/databuddy?days=${d}${rf}`, { force })
      .catch(() => hubGet<DatabuddySummary>(`/api/telemetry/databuddy?days=${d}${rf}`, { force }))
      .then(setDatabuddy)
      .catch(() => {});

    void hubGet<TokenHistoryResponse>("/api/tokens/history", { force })
      .then(setHistory)
      .catch(() => {});

    void hubGet<InsightsReport>(`/api/tokens/insights?days=${Math.min(d, 7)}${rf}`, { force })
      .then(setInsights)
      .catch(() => {});

    void hubGet<ProjectsAuditResponse>(`/api/projects/audit${rfq}`, { force })
      .then(setProjectsAudit)
      .catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    void prefetchHubBootstrap().then(() => {
      if (!active) return;
      const bSites = hubPeek<CloudflareSitesResponse>(`/api/telemetry/sites?days=${days}`);
      if (bSites) setSitesData((prev) => prev ?? bSites);
      const bDb =
        hubPeek<DatabuddySummary>(`/api/analytics/databuddy?days=${days}`) ??
        hubPeek<DatabuddySummary>(`/api/telemetry/databuddy?days=${days}`);
      if (bDb) setDatabuddy((prev) => prev ?? bDb);
      const bHist = hubPeek<TokenHistoryResponse>("/api/tokens/history");
      if (bHist) setHistory((prev) => prev ?? bHist);
      const bIns = hubPeek<InsightsReport>("/api/tokens/insights?days=3");
      if (bIns) setInsights((prev) => prev ?? bIns);
      const bAudit = hubPeek<ProjectsAuditResponse>("/api/projects/audit");
      if (bAudit) setProjectsAudit((prev) => prev ?? bAudit);
    });
    loadAll(days);
    return () => {
      active = false;
    };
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
    sites.length > 0
      ? Math.round((sites.reduce((a, s) => a + s.cacheRatio, 0) / sites.length) * 10) / 10
      : 0;
  const dbReady = (databuddy?.metrics ?? []).filter((m) => m.ok);
  const totalPv = Math.max(1, totals.pageViews);
  const topSite = sites[0];
  const peakDayReq = Math.max(...(sitesData?.dailyCombined ?? []).map((d) => d.requests), 0);

  const auditedProjects = projectsAudit?.projects ?? [];
  const filteredProjects = auditedProjects.filter((p) => {
    if (coverageFilter === "missing") {
      return !p.analytics.connected || p.analytics.missingFeatures.length > 0;
    }
    if (coverageFilter === "wired") {
      return p.analytics.connected || p.cloudflare.connected;
    }
    return true;
  });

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
    setStatusNote("Saved Databuddy settings locally and refreshed analytics coverage.");
    void loadAll(days, true);
  };

  const handleQuickCopyAnalyticsPrompt = async (project: ProjectSourceAudit) => {
    const prompt = buildProjectPrompt(project, "analytics");
    const ok = await copyTextToClipboard(prompt);
    if (ok) {
      setCopiedProjectSlug(project.slug);
      window.setTimeout(() => {
        setCopiedProjectSlug((cur) => (cur === project.slug ? null : cur));
      }, 2000);
    }
  };

  const exportReports = () => {
    const blob = new Blob(
      [JSON.stringify({ sitesData, databuddy, history, projectsAudit }, null, 2)],
      {
        type: "application/json",
      },
    );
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
          <HubButton onClick={() => loadAll(days, true)}>Refresh</HubButton>
          <HubButton onClick={exportReports}>Export Reports</HubButton>
        </>
      }
      statusLeft={`${sites.length} sites · ${auditedProjects.length} projects audited · ${fmtCompact(totals.pageViews)} pageviews · ${fmtCompact(histTokens)} tokens (30d)`}
      statusRight={`Detroit: ${fmtDetroit(sitesData?.fetchedAt ?? projectsAudit?.generatedAt ?? new Date().toISOString())}`}
    >
      {statusNote ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground">
          <span>{statusNote}</span>
          <button
            type="button"
            onClick={() => setStatusNote(null)}
            className="text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {showDbForm ? (
        <form
          onSubmit={(e) => void handleSaveDatabuddy(e)}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3.5 text-xs"
        >
          <div className="w-full text-muted-foreground">
            Saved locally to ~/.t3/customize-hub.json (never committed). BTG Gutters
            (c8c135f7-beb6-41d5-9118-a204fd0ba204) is pre-wired.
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
            className="rounded-md bg-[#d9480f] px-3 py-1.5 font-medium text-white hover:brightness-95"
          >
            Save &amp; sync
          </button>
        </form>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <HubKpiCard
          label="Web Sites & Traffic"
          value={fmtCompact(totals.pageViews)}
          unit="Pageviews"
          sub={`${fmtCompact(totals.uniques)} uniques · Top: ${topSite?.domain ?? "—"}`}
        />
        <HubKpiCard
          label="Databuddy & Conversions"
          value={
            databuddy?.configured
              ? fmtCompact(dbReady.reduce((a, m) => a + (m.visitors ?? 0), 0))
              : `${databuddy?.sites.length ?? projectsAudit?.summary.databuddyConnected ?? 1} Site`
          }
          unit={databuddy?.configured ? "Visitors" : "Wired"}
          right={!databuddy?.configured ? <HubBadge tone="warn">Key needed</HubBadge> : undefined}
          sub={
            databuddy?.configured
              ? `${dbReady.length} Databuddy sites live`
              : "btggutters.com wired · Add API key"
          }
          onClick={() => setShowDbForm((v) => !v)}
        />
        <HubKpiCard
          label="Edge Bandwidth & Cache"
          value={fmtBytes(totals.bytes)}
          unit="Total"
          sub={`${fmtCompact(totals.requests)} reqs · ${avgCache}% cache hit`}
        />
        <HubKpiCard
          label="Agent & Token Analytics"
          value={fmtCompact(histTokens)}
          unit="Tokens (30d)"
          sub={`$${fmtCompact(histCost)} est.${insights ? ` · ${fmtCompact(insights.totals.commands + insights.totals.toolCalls)} tool calls` : ""}`}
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
              <span
                key={s.domain}
                className="inline-flex items-center gap-1.5 text-muted-foreground"
              >
                <span
                  className="size-2 rounded-full"
                  style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }}
                />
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
          <div className="text-[11.5px] font-semibold text-foreground">
            Top Site Traffic Shares ({days}d)
          </div>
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
        title="Top 10 Active Projects — Analytics Coverage & Quick-Add Prompts"
        subtitle={
          projectsAudit
            ? `${projectsAudit.summary.analyticsConnected}/${projectsAudit.summary.totalProjects} connected · ${projectsAudit.summary.databuddyConnected} Databuddy · ${projectsAudit.summary.cloudflareConnected} Cloudflare zones`
            : "Auditing top active projects for analytics instrumentation"
        }
        right={
          <div className="flex flex-wrap items-center gap-2">
            <HubSegmented
              value={coverageFilter}
              onChange={setCoverageFilter}
              options={[
                { value: "all", label: `All (${auditedProjects.length})` },
                {
                  value: "missing",
                  label: `Needs setup (${auditedProjects.filter((p) => !p.analytics.connected || p.analytics.missingFeatures.length > 0).length})`,
                },
                {
                  value: "wired",
                  label: `Wired (${auditedProjects.filter((p) => p.analytics.connected || p.cloudflare.connected).length})`,
                },
              ]}
            />
          </div>
        }
      >
        {filteredProjects.length === 0 ? (
          <div className="rounded-lg bg-muted/35 px-3 py-6 text-center text-xs text-muted-foreground">
            {projectsAudit
              ? "No projects match this filter."
              : "Project audit data is syncing from 127.0.0.1:3775/api/projects/audit."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-[11.5px]">
              <colgroup>
                <col className="w-[18%]" />
                <col className="w-[13%]" />
                <col className="w-[11%]" />
                <col className="w-[11%]" />
                <col className="w-[14%]" />
                <col className="w-[14%]" />
                <col className="w-[19%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
                  <th className="px-2 py-2 font-semibold">Project</th>
                  <th className="px-2 py-2 font-semibold">Stack</th>
                  <th className="px-2 py-2 font-semibold">Source</th>
                  <th className="px-2 py-2 text-right font-semibold">7d Activity</th>
                  <th className="px-2 py-2 font-semibold">Detected</th>
                  <th className="px-2 py-2 font-semibold">Missing</th>
                  <th className="px-2 py-2 text-right font-semibold">Add Analytics</th>
                </tr>
              </thead>
              <tbody>
                {filteredProjects.map((p) => {
                  const source = analyticsSourceMeta(p);
                  const hasWebTraffic =
                    p.cloudflare.connected &&
                    (p.cloudflare.pageViews7d > 0 || p.cloudflare.requests7d > 0);
                  const isCopied = copiedProjectSlug === p.slug;
                  const detected = p.analytics.detectedFeatures;
                  const missing = p.analytics.missingFeatures;

                  return (
                    <tr
                      key={p.slug}
                      className="border-b border-border/60 last:border-0 hover:bg-muted/35"
                    >
                      <td className="px-2 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className="w-5 shrink-0 text-[10.5px] font-medium tabular-nums text-muted-foreground">
                            #{p.rank}
                          </span>
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-foreground">{p.title}</div>
                            <div className="truncate text-[10.5px] text-muted-foreground">
                              {p.domains.length > 0 ? p.domains[0] : p.kind}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="truncate px-2 py-2 text-muted-foreground" title={p.framework}>
                        {p.framework}
                      </td>
                      <td className="px-2 py-2">
                        <HubBadge tone={source.tone}>{source.label}</HubBadge>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                        {hasWebTraffic ? (
                          <div>
                            <div className="font-medium text-foreground">
                              {p.cloudflare.pageViews7d > 0
                                ? `${fmtCompact(p.cloudflare.pageViews7d)} views`
                                : `${fmtCompact(p.cloudflare.requests7d)} reqs`}
                            </div>
                            <div className="text-[10.5px] text-muted-foreground">
                              {fmtCompact(p.cloudflare.uniques7d)} uniq
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div className="font-medium text-foreground">{p.recentThreads} thr</div>
                            <div className="text-[10.5px] text-muted-foreground">
                              {p.activeThreads > 0 ? `${p.activeThreads} active` : p.kind}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {detected.length > 0 ? (
                          <div
                            className="flex flex-wrap gap-1"
                            title={p.analytics.evidence.join(" · ")}
                          >
                            {detected.slice(0, 2).map((feat) => (
                              <HubBadge key={feat} tone="ok">
                                {feat}
                              </HubBadge>
                            ))}
                            {detected.length > 2 ? (
                              <HubBadge tone="neutral">+{detected.length - 2}</HubBadge>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">None</span>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {missing.length > 0 ? (
                          <span
                            className="block truncate text-[11px] text-muted-foreground"
                            title={missing.join(", ")}
                          >
                            {missing.slice(0, 2).join(", ")}
                            {missing.length > 2 ? ` +${missing.length - 2}` : ""}
                          </span>
                        ) : (
                          <HubBadge tone="ok">Covered</HubBadge>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <HubButton
                            variant={isCopied ? "primary" : "outline"}
                            onClick={() => void handleQuickCopyAnalyticsPrompt(p)}
                          >
                            {isCopied ? <Check className="size-3" /> : <Copy className="size-3" />}
                            {isCopied ? "Copied" : "Copy Prompt"}
                          </HubButton>
                          <HubButton
                            onClick={() => setDrawerProject(p)}
                            title="Customize analytics features"
                          >
                            <SlidersHorizontal className="size-3" />
                            Features
                          </HubButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </HubPanel>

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
                  <tr
                    key={s.zoneId}
                    className="border-b border-border/60 last:border-0 hover:bg-muted/35"
                  >
                    <td className="px-2.5 py-2 font-semibold text-foreground">{s.domain}</td>
                    <td className="px-2.5 py-2">
                      {s.databuddyWebsiteId ? (
                        <HubBadge tone="info">Databuddy + CF</HubBadge>
                      ) : (
                        <span className="text-muted-foreground">Cloudflare</span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-right font-medium tabular-nums">
                      {fmtCompact(s.pageViews)}
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.uniques)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">
                      {fmtCompact(s.requests)}
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtBytes(s.bytes)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">
                      {s.cacheRatio.toFixed(1)}%
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums">
                      {s.errorRatePct.toFixed(1)}%
                    </td>
                    <td className="px-2.5 py-2">
                      <HubSparkline
                        values={s.daily.map((d) => d.pageViews)}
                        color={SERIES_COLORS[idx % SERIES_COLORS.length]!}
                      />
                    </td>
                    <td className="px-2.5 py-2 text-muted-foreground">
                      {sharePct >= 1
                        ? `${sharePct}% of portfolio views`
                        : s.threats > 0
                          ? `${s.threats} threats blocked`
                          : `${fmtCompact(s.requests)} edge hits`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </HubPanel>

      <PromptCopyDrawer
        project={drawerProject}
        mode="analytics"
        onClose={() => setDrawerProject(null)}
      />
    </HubPage>
  );
}
