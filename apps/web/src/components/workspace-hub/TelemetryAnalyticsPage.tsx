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
  HubStatusTimeline,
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
  type CloudflareWorkersResponse,
  type DatabuddySummary,
  type FleetResponse,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
  type SiteProbeResult,
  type SpendResponse,
} from "./hubApi";
import {
  PromptCopyDrawer,
  buildProjectPrompt,
  copyTextToClipboard,
  type PromptMode,
} from "./PromptCopyDrawer";
import { FleetProjectsPanel } from "./FleetProjectsPanel";

export type TelemetryAnalyticsTab = "projects" | "sites" | "traffic" | "coverage";
type AnalyticsMetric = "pageViews" | "requests" | "uniques" | "bytes" | "errors";
type CoverageFilter = "all" | "needs_setup" | "wired";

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

export function TelemetryAnalyticsPage({
  initialTab = "sites",
}: {
  initialTab?: TelemetryAnalyticsTab;
}) {
  const [tab, setTab] = useState<TelemetryAnalyticsTab>(initialTab);
  const [days, setDays] = useState(7);
  const [metric, setMetric] = useState<AnalyticsMetric>("pageViews");
  const [coverageFilter, setCoverageFilter] = useState<CoverageFilter>("all");
  const [fleetRefresh, setFleetRefresh] = useState(0);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const [sitesData, setSitesData] = useState<CloudflareSitesResponse | null>(() =>
    hubPeek<CloudflareSitesResponse>("/api/telemetry/sites?days=7"),
  );
  const [workersData, setWorkersData] = useState<CloudflareWorkersResponse | null>(() =>
    hubPeek<CloudflareWorkersResponse>("/api/telemetry/workers"),
  );
  const [spendData, setSpendData] = useState<SpendResponse | null>(() =>
    hubPeek<SpendResponse>("/api/telemetry/spend"),
  );
  const [fleetData, setFleetData] = useState<FleetResponse | null>(() =>
    hubPeek<FleetResponse>("/api/telemetry/fleet"),
  );
  const [databuddy, setDatabuddy] = useState<DatabuddySummary | null>(
    () =>
      hubPeek<DatabuddySummary>("/api/analytics/databuddy?days=7") ??
      hubPeek<DatabuddySummary>("/api/telemetry/databuddy?days=7"),
  );
  const [projectsAudit, setProjectsAudit] = useState<ProjectsAuditResponse | null>(() =>
    hubPeek<ProjectsAuditResponse>("/api/projects/audit"),
  );

  const [probes, setProbes] = useState<Map<string, SiteProbeResult>>(() => new Map());
  const [probing, setProbing] = useState(false);
  const [isolatedDomain, setIsolatedDomain] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  const [showDbForm, setShowDbForm] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [extraDomain, setExtraDomain] = useState("");
  const [extraSiteId, setExtraSiteId] = useState("");
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [drawerState, setDrawerState] = useState<{
    project: ProjectSourceAudit;
    mode: PromptMode;
  } | null>(null);

  const loadAll = useCallback((d: number, force = false) => {
    setError(null);
    const rf = force ? "&refresh=1" : "";
    const rfq = force ? "?refresh=1" : "";

    const cachedSites = hubPeek<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}`);
    if (cachedSites) setSitesData(cachedSites);

    void hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}${rf}`, { force })
      .then((res) => {
        setError(null);
        setSitesData(res);
      })
      .catch(() => {
        setSitesData((prev) => {
          if (!prev) {
            setError(
              "Local data service unreachable on 127.0.0.1:3775. Run `bun tools/hub.ts serve` in customize.",
            );
          }
          return prev;
        });
      });

    void hubGet<CloudflareWorkersResponse>(`/api/telemetry/workers${rfq}`, { force })
      .then(setWorkersData)
      .catch(() => {});

    void hubGet<SpendResponse>(`/api/telemetry/spend${rfq}`, { force })
      .then(setSpendData)
      .catch(() => {});

    void hubGet<FleetResponse>(`/api/telemetry/fleet${rfq}`, { force })
      .then(setFleetData)
      .catch(() => {});

    void hubGet<DatabuddySummary>(`/api/analytics/databuddy?days=${d}${rf}`, { force })
      .catch(() => hubGet<DatabuddySummary>(`/api/telemetry/databuddy?days=${d}${rf}`, { force }))
      .then(setDatabuddy)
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
      const bWorkers = hubPeek<CloudflareWorkersResponse>("/api/telemetry/workers");
      if (bWorkers) setWorkersData((prev) => prev ?? bWorkers);
      const bSpend = hubPeek<SpendResponse>("/api/telemetry/spend");
      if (bSpend) setSpendData((prev) => prev ?? bSpend);
      const bFleet = hubPeek<FleetResponse>("/api/telemetry/fleet");
      if (bFleet) setFleetData((prev) => prev ?? bFleet);
      const bDb =
        hubPeek<DatabuddySummary>(`/api/analytics/databuddy?days=${days}`) ??
        hubPeek<DatabuddySummary>(`/api/telemetry/databuddy?days=${days}`);
      if (bDb) setDatabuddy((prev) => prev ?? bDb);
      const bAudit = hubPeek<ProjectsAuditResponse>("/api/projects/audit");
      if (bAudit) setProjectsAudit((prev) => prev ?? bAudit);
    });
    loadAll(days);
    return () => {
      active = false;
    };
  }, [days, loadAll]);

  const sites = sitesData?.sites ?? [];
  const topSites = sites.slice(0, 10);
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

  const reqSeries = topSites.map((s, idx) => {
    const byDate = new Map(s.daily.map((d) => [d.date, d.requests]));
    const dimmed = isolatedDomain && isolatedDomain !== s.domain;
    return {
      name: s.domain,
      color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
      values: labels.map((lb) => byDate.get(lb) ?? 0),
      opacity: dimmed ? 0.14 : 0.94,
      width: isolatedDomain === s.domain ? 2.8 : 1.9,
    };
  });

  const analyticsSeries = topSites.map((s, idx) => {
    const byDate = new Map(
      s.daily.map((d) => [d.date, metric === "errors" ? d.status4xx + d.status5xx : d[metric]]),
    );
    return {
      name: s.domain,
      color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
      values: labels.map((lb) => byDate.get(lb) ?? 0),
    };
  });

  const spendAnoms = spendData?.data?.anomalies ?? [];
  const openIssues = Array.isArray(fleetData?.issues?.data) ? fleetData.issues.data : [];
  const workers = workersData?.workers ?? [];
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
    const analyticsMissing = !p.analytics.connected || p.analytics.missingFeatures.length > 0;
    const loggingMissing = p.logging.level !== "structured" || p.logging.missingFeatures.length > 0;
    if (coverageFilter === "needs_setup") return analyticsMissing || loggingMissing;
    if (coverageFilter === "wired") return !analyticsMissing && !loggingMissing;
    return true;
  });

  const handleProbe = async () => {
    if (sites.length === 0) return;
    setProbing(true);
    const res = await hubPost<{ results: SiteProbeResult[] }>("/api/telemetry/probe", {
      domains: sites.map((s) => s.domain),
    }).finally(() => setProbing(false));
    setProbes((prev) => {
      const next = new Map(prev);
      for (const r of res.results ?? []) next.set(r.domain, r);
      return next;
    });
  };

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

  const handleQuickCopy = async (project: ProjectSourceAudit, mode: PromptMode) => {
    const prompt = buildProjectPrompt(project, mode);
    const ok = await copyTextToClipboard(prompt);
    if (ok) {
      const key = `${project.slug}:${mode}`;
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 2000);
    }
  };

  const exportReports = () => {
    const blob = new Blob(
      [JSON.stringify({ sitesData, workersData, spendData, databuddy, projectsAudit }, null, 2)],
      { type: "application/json" },
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `telemetry-analytics-${days}d-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const tabOptions: Array<{ value: TelemetryAnalyticsTab; label: string }> = [
    { value: "projects", label: "Every Project" },
    { value: "sites", label: "Sites & Edge" },
    { value: "traffic", label: "Traffic & Growth" },
    { value: "coverage", label: "Coverage & Audit" },
  ];

  return (
    <HubPage
      title="Telemetry & Analytics"
      headerCenter={<HubSegmented value={tab} onChange={setTab} options={tabOptions} />}
      headerRight={
        <>
          {tab !== "projects" ? (
            <>
              <HubDateRangePill days={days} />
              <HubSegmented
                value={days}
                onChange={setDays}
                options={[
                  { value: 3, label: "3d" },
                  { value: 7, label: "7d" },
                  { value: 14, label: "14d" },
                  { value: 30, label: "30d" },
                ]}
              />
            </>
          ) : null}
          {tab === "sites" ? (
            <HubButton variant="primary" disabled={probing} onClick={() => void handleProbe()}>
              {probing ? "Probing…" : "Probe sites"}
            </HubButton>
          ) : null}
          {tab === "traffic" ? (
            <HubButton onClick={() => setShowDbForm((v) => !v)}>
              {databuddy?.configured ? "Databuddy" : "Connect Databuddy"}
            </HubButton>
          ) : null}
          <HubButton
            onClick={() => {
              loadAll(days, true);
              setFleetRefresh((n) => n + 1);
            }}
          >
            Refresh
          </HubButton>
          {tab === "traffic" || tab === "coverage" ? (
            <HubButton onClick={exportReports}>Export</HubButton>
          ) : null}
        </>
      }
      statusLeft={
        sitesData
          ? `${sites.length} Cloudflare sites · ${workers.length} workers · ${fmtCompact(totals.pageViews)} pageviews · ${fmtCompact(totals.requests)} reqs · ${fmtBytes(totals.bytes)} · ${spendAnoms.length} spend alert${spendAnoms.length === 1 ? "" : "s"}`
          : "Syncing site telemetry & analytics…"
      }
      statusRight={`Detroit: ${fmtDetroit(sitesData?.fetchedAt ?? workersData?.fetchedAt ?? projectsAudit?.generatedAt ?? new Date().toISOString())}`}
    >
      {/* Mobile switcher */}
      <div className="lg:hidden">
        <HubSegmented value={tab} onChange={setTab} options={tabOptions} />
      </div>

      {error ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
          {error}
        </div>
      ) : null}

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

      {tab === "projects" ? <FleetProjectsPanel refreshKey={fleetRefresh} /> : null}

      {tab === "sites" ? (
        <>
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
            <HubPanel
              title={`Multi-Site Traffic & Spike Timeline (${days}d · ${topSites.length} curves)`}
              subtitle="Click any domain pill or spike card to isolate its curve"
              right={
                isolatedDomain ? (
                  <button
                    type="button"
                    onClick={() => setIsolatedDomain("")}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Show all
                  </button>
                ) : null
              }
              className="lg:col-span-7"
            >
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]">
                {topSites.map((s, idx) => (
                  <button
                    key={s.domain}
                    type="button"
                    onClick={() => setIsolatedDomain(isolatedDomain === s.domain ? "" : s.domain)}
                    className={`inline-flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-muted ${
                      isolatedDomain && isolatedDomain !== s.domain ? "opacity-30" : ""
                    }`}
                  >
                    <span
                      className="size-2 rounded-full"
                      style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }}
                    />
                    <span className="font-medium text-foreground">{s.domain}</span>
                  </button>
                ))}
              </div>

              <HubMultiLineChart
                labels={labels}
                series={reqSeries}
                height={236}
                calloutVariant="spike"
                calloutTitle="SPIKE DETECTED"
                calloutDetail={(pk) => `${pk.series} · ${pk.label}`}
                calloutActionLabel={isolatedDomain ? "Reset view" : "Isolate site"}
                onCalloutAction={(domain) =>
                  setIsolatedDomain(isolatedDomain === domain ? "" : domain)
                }
              />
            </HubPanel>

            <HubPanel
              title="System Status Page — Health & Incident Log"
              subtitle="Segmented daily edge health across top domains + active guardrails"
              className="lg:col-span-5"
            >
              <div className="flex flex-col gap-1.5">
                {sites.slice(0, 10).map((s) => {
                  const probe = probes.get(s.domain);
                  const ticks = s.daily.map((d) => {
                    const err5xxPct = d.requests > 0 ? (d.status5xx / d.requests) * 100 : 0;
                    const err4xxPct = d.requests > 0 ? (d.status4xx / d.requests) * 100 : 0;
                    const state: "ok" | "warn" | "err" =
                      d.status5xx > 10 || err5xxPct >= 1
                        ? "err"
                        : d.status5xx > 0 || err4xxPct >= 65
                          ? "warn"
                          : "ok";
                    return {
                      date: d.date,
                      state,
                      title: `${d.date}: ${d.requests} reqs, ${d.status4xx} 4xx, ${d.status5xx} 5xx`,
                    };
                  });
                  const fiveXxPct =
                    s.requests > 0 ? Math.round((s.status5xx / s.requests) * 10000) / 100 : 0;
                  return (
                    <HubStatusTimeline
                      key={s.zoneId}
                      domain={s.domain}
                      ticks={ticks}
                      rightText={
                        probe
                          ? probe.ok
                            ? `${probe.ttfbMs}ms`
                            : "ERR"
                          : s.status5xx > 0
                            ? `${s.status5xx} 5xx`
                            : fmtCompact(s.requests)
                      }
                      rightTone={probe ? (probe.ok ? "ok" : "err") : fiveXxPct >= 1 ? "err" : "ok"}
                      onClick={() => setIsolatedDomain(isolatedDomain === s.domain ? "" : s.domain)}
                    />
                  );
                })}
              </div>

              <div className="mt-1 border-t border-border/70 pt-2">
                <div className="mb-1.5 text-[11.5px] font-semibold text-foreground">
                  Recent Incidents &amp; Spend Guardrails
                </div>
                <div className="flex max-h-36 flex-col gap-1.5 overflow-y-auto text-[11.5px]">
                  {spendAnoms.map((a) => (
                    <div
                      key={a.key}
                      className="flex items-start gap-2 rounded-md border border-red-500/25 bg-red-500/8 px-2 py-1.5"
                    >
                      <HubBadge tone="err">{a.service}</HubBadge>
                      <span
                        className="line-clamp-2 min-w-0 flex-1 text-foreground"
                        title={a.message}
                      >
                        {a.message}
                      </span>
                    </div>
                  ))}
                  {(() => {
                    const grouped = new Map<
                      string,
                      { repo: string; text: string; count: number }
                    >();
                    for (const iss of openIssues) {
                      const repo = iss.repo ?? "fleet";
                      const raw = iss.how ?? iss.where ?? iss.why ?? iss.fp ?? "Open issue";
                      const stem = raw.split(":")[0]?.trim() || raw.slice(0, 44);
                      const key = `${repo}::${stem}`;
                      const prev = grouped.get(key);
                      if (prev) prev.count += iss.count ?? 1;
                      else grouped.set(key, { repo, text: raw, count: iss.count ?? 1 });
                    }
                    return [...grouped.values()].slice(0, 4).map((iss, idx) => (
                      <div
                        key={`${iss.repo}-${idx}`}
                        className="flex items-start gap-2 rounded-md bg-muted/45 px-2 py-1 text-muted-foreground"
                      >
                        <span className="shrink-0 font-mono text-[11px] font-semibold text-foreground">
                          {iss.repo}
                        </span>
                        <span className="min-w-0 flex-1 truncate" title={iss.text}>
                          {iss.text}
                        </span>
                        <span className="shrink-0 tabular-nums">{iss.count}x</span>
                      </div>
                    ));
                  })()}
                  {spendAnoms.length === 0 && openIssues.length === 0 ? (
                    <div className="text-muted-foreground">
                      All monitored budgets and services clear.
                    </div>
                  ) : null}
                </div>
              </div>
            </HubPanel>
          </div>

          <HubPanel
            title="Cloudflare Workers & Edge Telemetry"
            subtitle={
              workersData && workers.length > 0
                ? `${workersData.totals.workers} scripts · ${fmtCompact(workersData.totals.requests7d)} requests (7d) · ${fmtCompact(workersData.totals.errors7d)} errors · ${fmtCompact(workersData.totals.subrequests7d)} subrequests`
                : "7-day Worker invocations, CPU quantiles, and observability status"
            }
            right={
              workersData?.fetchedAt ? (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  Updated {fmtDetroit(workersData.fetchedAt, false)}
                </span>
              ) : null
            }
          >
            {workers.length === 0 ? (
              <div className="rounded-lg bg-muted/35 px-3 py-3 text-[12px] text-muted-foreground">
                {workersData?.error
                  ? `Cloudflare Workers API: ${workersData.error}`
                  : workersData
                    ? "No Cloudflare Workers scripts reported for this account."
                    : "Syncing Cloudflare Workers telemetry from 127.0.0.1:3775/api/telemetry/workers."}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[12px]">
                  <thead>
                    <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                      <th className="px-2.5 py-2 font-semibold">Worker Script</th>
                      <th className="px-2.5 py-2 font-semibold">Linked Project</th>
                      <th className="px-2.5 py-2 text-right font-semibold">7d Requests</th>
                      <th className="px-2.5 py-2 text-right font-semibold">Error %</th>
                      <th className="px-2.5 py-2 text-right font-semibold">Subrequests</th>
                      <th className="px-2.5 py-2 text-right font-semibold">CPU p50 / p99</th>
                      <th className="px-2.5 py-2 font-semibold">Observability / Logpush</th>
                    </tr>
                  </thead>
                  <tbody>
                    {workers.map((w) => {
                      const errTone =
                        w.errorRatePct >= 2 || w.errors7d >= 25
                          ? "bg-red-500/12 font-semibold text-red-700 dark:text-red-300"
                          : w.errorRatePct > 0 || w.errors7d > 0
                            ? "bg-amber-500/12 font-semibold text-amber-700 dark:text-amber-300"
                            : "";
                      return (
                        <tr
                          key={w.scriptName}
                          className="border-b border-border/60 last:border-0 hover:bg-muted/35"
                        >
                          <td className="px-2.5 py-2">
                            <div className="font-mono text-[11.5px] font-semibold text-foreground">
                              {w.scriptName}
                            </div>
                            {w.modifiedOn ? (
                              <div className="text-[10.5px] text-muted-foreground">
                                Deployed {fmtDetroit(w.modifiedOn, true)}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-2.5 py-2 text-muted-foreground">
                            {w.projectTitle ? (
                              <span className="font-medium text-foreground">{w.projectTitle}</span>
                            ) : (
                              <span>Unlinked</span>
                            )}
                          </td>
                          <td className="px-2.5 py-2 text-right font-medium tabular-nums">
                            {fmtCompact(w.requests7d)}
                          </td>
                          <td className={`rounded px-2.5 py-2 text-right tabular-nums ${errTone}`}>
                            {w.errorRatePct.toFixed(2)}%
                            {w.errors7d > 0 ? (
                              <span className="ml-1 text-[10.5px] opacity-80">
                                ({fmtCompact(w.errors7d)})
                              </span>
                            ) : null}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums text-muted-foreground">
                            {fmtCompact(w.subrequests7d)}
                          </td>
                          <td className="px-2.5 py-2 text-right font-mono text-[11.5px] tabular-nums text-foreground">
                            {w.cpuP50Ms.toFixed(1)}ms / {w.cpuP99Ms.toFixed(1)}ms
                          </td>
                          <td className="px-2.5 py-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <HubBadge tone={w.observabilityEnabled ? "ok" : "warn"}>
                                {w.observabilityEnabled ? "Observability" : "Obs off"}
                              </HubBadge>
                              {w.logpush ? <HubBadge tone="info">Logpush</HubBadge> : null}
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
            title={`Active Sites & Edge Nodes (${sites.length} Domains)`}
            subtitle={
              sitesData
                ? `${fmtCompact(sitesData.totals.requests)} requests · ${fmtCompact(sitesData.totals.pageViews)} pageviews · ${fmtCompact(sitesData.totals.threats)} threats blocked`
                : "Syncing Cloudflare zones…"
            }
          >
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[12px]">
                <thead>
                  <tr className="border-b border-border text-left text-[11.5px] text-muted-foreground">
                    <th className="px-2.5 py-2 font-semibold">Site / Domain</th>
                    <th className="px-2.5 py-2 font-semibold">Edge / Probe</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Requests</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Pageviews</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Uniques</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Cache %</th>
                    <th className="px-2.5 py-2 text-right font-semibold">4xx / 5xx</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Error %</th>
                    <th className="px-2.5 py-2 font-semibold">{days}d Trend</th>
                    <th className="px-2.5 py-2 font-semibold">Instrumentation</th>
                  </tr>
                </thead>
                <tbody>
                  {sites.map((s, idx) => {
                    const probe = probes.get(s.domain);
                    const errTone =
                      s.status5xx > 10
                        ? "bg-red-500/12 font-semibold text-red-700 dark:text-red-300"
                        : s.errorRatePct > 20
                          ? "bg-amber-500/12 font-semibold text-amber-700 dark:text-amber-300"
                          : "";
                    return (
                      <tr
                        key={s.zoneId}
                        onClick={() =>
                          setIsolatedDomain(isolatedDomain === s.domain ? "" : s.domain)
                        }
                        className={`cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/35 ${
                          isolatedDomain === s.domain ? "bg-muted/45" : ""
                        }`}
                      >
                        <td className="px-2.5 py-2 font-semibold text-foreground">{s.domain}</td>
                        <td className="px-2.5 py-2 tabular-nums">
                          {probe ? (
                            probe.ok ? (
                              <HubBadge tone="ok">
                                {probe.status} · {probe.ttfbMs}ms
                              </HubBadge>
                            ) : (
                              <HubBadge tone="err">
                                {probe.status ?? "ERR"} · {probe.ttfbMs}ms
                              </HubBadge>
                            )
                          ) : (
                            <span className="text-muted-foreground">{s.plan}</span>
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {fmtCompact(s.requests)}
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {fmtCompact(s.pageViews)}
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {fmtCompact(s.uniques)}
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {s.cacheRatio.toFixed(1)}%
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums text-muted-foreground">
                          {fmtCompact(s.status4xx)} / {fmtCompact(s.status5xx)}
                        </td>
                        <td className={`rounded px-2.5 py-2 text-right tabular-nums ${errTone}`}>
                          {s.errorRatePct.toFixed(1)}%
                        </td>
                        <td className="px-2.5 py-2">
                          <HubSparkline
                            values={s.daily.map((d) => d.requests)}
                            color={SERIES_COLORS[idx % SERIES_COLORS.length]!}
                          />
                        </td>
                        <td className="px-2.5 py-2">
                          {s.databuddyWebsiteId ? (
                            <HubBadge tone="info">Databuddy</HubBadge>
                          ) : (
                            <span className="text-muted-foreground">Cloudflare</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </HubPanel>
        </>
      ) : null}

      {tab === "traffic" ? (
        <>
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
              right={
                !databuddy?.configured ? <HubBadge tone="warn">Key needed</HubBadge> : undefined
              }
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
              label="Coverage & Safety"
              value={
                projectsAudit
                  ? `${projectsAudit.summary.analyticsConnected}/${projectsAudit.summary.totalProjects}`
                  : "—"
              }
              unit="Analytics"
              sub={
                projectsAudit
                  ? `${projectsAudit.summary.structuredLoggingCount}/${projectsAudit.summary.totalProjects} structured logging`
                  : "Click to inspect audit"
              }
              onClick={() => setTab("coverage")}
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
                series={analyticsSeries}
                height={240}
                formatY={metric === "bytes" ? fmtBytes : fmtCompact}
                calloutVariant="peak"
                calloutTitle="PEAK ACTIVITY"
                calloutDetail={(pk) => `${pk.series} · ${pk.label}`}
              />
            </HubPanel>

            <HubPanel
              title="Traffic Share & Edge Efficiency"
              subtitle="Cross-site traffic distribution & cache performance"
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
                Peak Usage &amp; Efficiency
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
                  label="Threats Blocked"
                  pct={Math.min(100, totals.threats > 0 ? 64 : 8)}
                  color="#d9480f"
                  rightText={fmtCompact(totals.threats)}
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
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {fmtCompact(s.uniques)}
                        </td>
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
        </>
      ) : null}

      {tab === "coverage" ? (
        <HubPanel
          title="Top 10 Active Projects — Analytics & Safe Logging Audit"
          subtitle={
            projectsAudit
              ? `${projectsAudit.summary.analyticsConnected}/${projectsAudit.summary.totalProjects} analytics wired · ${projectsAudit.summary.structuredLoggingCount}/${projectsAudit.summary.totalProjects} structured logging · zero Durable Object write guardrails`
              : "Auditing top active projects for analytics & safe logging coverage"
          }
          right={
            <HubSegmented
              value={coverageFilter}
              onChange={setCoverageFilter}
              options={[
                { value: "all", label: `All (${auditedProjects.length})` },
                {
                  value: "needs_setup",
                  label: `Needs setup (${
                    auditedProjects.filter(
                      (p) =>
                        !p.analytics.connected ||
                        p.analytics.missingFeatures.length > 0 ||
                        p.logging.level !== "structured" ||
                        p.logging.missingFeatures.length > 0,
                    ).length
                  })`,
                },
                {
                  value: "wired",
                  label: `Fully wired (${
                    auditedProjects.filter(
                      (p) =>
                        p.analytics.connected &&
                        p.analytics.missingFeatures.length === 0 &&
                        p.logging.level === "structured" &&
                        p.logging.missingFeatures.length === 0,
                    ).length
                  })`,
                },
              ]}
            />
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
              <table className="w-full border-collapse text-[11.5px]">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
                    <th className="px-2 py-2 font-semibold">Project</th>
                    <th className="px-2 py-2 font-semibold">Analytics</th>
                    <th className="px-2 py-2 font-semibold">Logging</th>
                    <th className="px-2 py-2 font-semibold">CF Obs / Async</th>
                    <th className="px-2 py-2 text-right font-semibold">7d Activity</th>
                    <th className="px-2 py-2 text-right font-semibold">Analytics Prompt</th>
                    <th className="px-2 py-2 text-right font-semibold">Logging Prompt</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProjects.map((p) => {
                    const source = analyticsSourceMeta(p);
                    const hasWebTraffic =
                      p.cloudflare.connected &&
                      (p.cloudflare.pageViews7d > 0 || p.cloudflare.requests7d > 0);
                    const hasCfRuntime =
                      p.workerNames.length > 0 || p.cloudflare.connected || p.kind === "worker";
                    const levelMeta =
                      p.logging.level === "structured"
                        ? { label: "Structured", tone: "ok" as const }
                        : p.logging.level === "basic"
                          ? { label: "Basic", tone: "warn" as const }
                          : { label: "None", tone: "err" as const };
                    const analyticsCopied = copiedKey === `${p.slug}:analytics`;
                    const loggingCopied = copiedKey === `${p.slug}:logging`;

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
                              <div className="truncate font-semibold text-foreground">
                                {p.title}
                              </div>
                              <div className="truncate text-[10.5px] text-muted-foreground">
                                {p.domains[0] ?? p.workerNames[0] ?? p.framework}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex flex-col gap-1">
                            <div>
                              <HubBadge tone={source.tone}>{source.label}</HubBadge>
                            </div>
                            {p.analytics.missingFeatures.length > 0 ? (
                              <span
                                className="max-w-[170px] truncate text-[10.5px] text-muted-foreground"
                                title={p.analytics.missingFeatures.join(", ")}
                              >
                                Missing: {p.analytics.missingFeatures.slice(0, 2).join(", ")}
                                {p.analytics.missingFeatures.length > 2
                                  ? ` +${p.analytics.missingFeatures.length - 2}`
                                  : ""}
                              </span>
                            ) : (
                              <span className="text-[10.5px] text-muted-foreground">Covered</span>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex flex-col gap-1">
                            <div>
                              <HubBadge tone={levelMeta.tone}>{levelMeta.label}</HubBadge>
                            </div>
                            <span
                              className="max-w-[190px] truncate text-[10.5px] text-muted-foreground"
                              title={p.logging.safetyNote}
                            >
                              {p.logging.safetyNote || "Async & zero DO writes"}
                            </span>
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex flex-wrap gap-1">
                            {p.logging.cloudflareObservability ? (
                              <HubBadge tone="ok">Obs On</HubBadge>
                            ) : hasCfRuntime ? (
                              <HubBadge tone="warn">Obs Off</HubBadge>
                            ) : (
                              <HubBadge tone="neutral">Local</HubBadge>
                            )}
                            <HubBadge tone={p.logging.nonBlocking ? "ok" : "warn"}>
                              {p.logging.nonBlocking ? "Async" : "Check"}
                            </HubBadge>
                          </div>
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
                              <div className="font-medium text-foreground">
                                {p.recentThreads} thr
                              </div>
                              <div className="text-[10.5px] text-muted-foreground">
                                {p.activeThreads > 0 ? `${p.activeThreads} active` : p.kind}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-2 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            <HubButton
                              variant={analyticsCopied ? "primary" : "outline"}
                              onClick={() => void handleQuickCopy(p, "analytics")}
                            >
                              {analyticsCopied ? (
                                <Check className="size-3" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                              {analyticsCopied ? "Copied" : "Copy"}
                            </HubButton>
                            <HubButton
                              onClick={() => setDrawerState({ project: p, mode: "analytics" })}
                              title="Customize analytics features"
                            >
                              <SlidersHorizontal className="size-3" />
                            </HubButton>
                          </div>
                        </td>
                        <td className="px-2 py-2 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            <HubButton
                              variant={loggingCopied ? "primary" : "outline"}
                              onClick={() => void handleQuickCopy(p, "logging")}
                            >
                              {loggingCopied ? (
                                <Check className="size-3" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                              {loggingCopied ? "Copied" : "Copy"}
                            </HubButton>
                            <HubButton
                              onClick={() => setDrawerState({ project: p, mode: "logging" })}
                              title="Configure safe logging features"
                            >
                              <SlidersHorizontal className="size-3" />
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
      ) : null}

      <PromptCopyDrawer
        project={drawerState?.project ?? null}
        mode={drawerState?.mode ?? "analytics"}
        onClose={() => setDrawerState(null)}
      />
    </HubPage>
  );
}
