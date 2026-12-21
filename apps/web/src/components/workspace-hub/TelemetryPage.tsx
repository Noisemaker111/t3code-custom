import { useCallback, useEffect, useState } from "react";
import { Check, Copy, SlidersHorizontal } from "lucide-react";
import {
  HubBadge,
  HubButton,
  HubDateRangePill,
  HubMultiLineChart,
  HubPage,
  HubPanel,
  HubSegmented,
  HubSparkline,
  HubStatusTimeline,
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
  type FleetResponse,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
  type SiteProbeResult,
  type SpendResponse,
} from "./hubApi";
import { PromptCopyDrawer, buildProjectPrompt, copyTextToClipboard } from "./PromptCopyDrawer";

type LoggingFilter = "all" | "needs_setup" | "structured";

export function TelemetryPage() {
  const [days, setDays] = useState(7);
  const [loggingFilter, setLoggingFilter] = useState<LoggingFilter>("all");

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
  const [projectsAudit, setProjectsAudit] = useState<ProjectsAuditResponse | null>(() =>
    hubPeek<ProjectsAuditResponse>("/api/projects/audit"),
  );

  const [probes, setProbes] = useState<Map<string, SiteProbeResult>>(() => new Map());
  const [probing, setProbing] = useState(false);
  const [isolatedDomain, setIsolatedDomain] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [drawerProject, setDrawerProject] = useState<ProjectSourceAudit | null>(null);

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
  const labels = (sitesData?.dailyCombined ?? []).map((d) => d.date);
  const series = topSites.map((s, idx) => {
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

  const spendAnoms = spendData?.data?.anomalies ?? [];
  const openIssues = Array.isArray(fleetData?.issues?.data) ? fleetData.issues.data : [];
  const workers = workersData?.workers ?? [];

  const auditedProjects = projectsAudit?.projects ?? [];
  const filteredProjects = auditedProjects.filter((p) => {
    if (loggingFilter === "needs_setup")
      return p.logging.level !== "structured" || p.logging.missingFeatures.length > 0;
    if (loggingFilter === "structured") return p.logging.level === "structured";
    return true;
  });

  const handleProbe = async () => {
    if (sites.length === 0) return;
    setProbing(true);
    try {
      const res = await hubPost<{ results: SiteProbeResult[] }>("/api/telemetry/probe", {
        domains: sites.map((s) => s.domain),
      });
      setProbes((prev) => {
        const next = new Map(prev);
        for (const r of res.results ?? []) next.set(r.domain, r);
        return next;
      });
    } finally {
      setProbing(false);
    }
  };

  const handleQuickCopyLoggingPrompt = async (project: ProjectSourceAudit) => {
    const prompt = buildProjectPrompt(project, "logging");
    const ok = await copyTextToClipboard(prompt);
    if (ok) {
      setCopiedSlug(project.slug);
      window.setTimeout(() => {
        setCopiedSlug((cur) => (cur === project.slug ? null : cur));
      }, 2000);
    }
  };

  return (
    <HubPage
      title="Telemetry"
      subtitle="Global Dashboard"
      headerRight={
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
          <HubButton variant="primary" disabled={probing} onClick={() => void handleProbe()}>
            {probing ? "Probing…" : "Probe sites"}
          </HubButton>
          <HubButton onClick={() => loadAll(days, true)}>Refresh</HubButton>
        </>
      }
      statusLeft={
        sitesData
          ? `${sites.length} Cloudflare sites · ${workers.length} workers · ${fmtCompact(sitesData.totals.requests)} reqs · ${fmtBytes(sitesData.totals.bytes)} transferred · ${spendAnoms.length} spend alert${spendAnoms.length === 1 ? "" : "s"}`
          : "Syncing site telemetry…"
      }
      statusRight={`Detroit: ${fmtDetroit(sitesData?.fetchedAt ?? workersData?.fetchedAt ?? new Date().toISOString())}`}
    >
      {error ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
          {error}
        </div>
      ) : null}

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
            series={series}
            height={236}
            calloutVariant="spike"
            calloutTitle="SPIKE DETECTED"
            calloutDetail={(pk) => `${pk.series} · ${pk.label}`}
            calloutActionLabel={isolatedDomain ? "Reset view" : "Isolate site"}
            onCalloutAction={(domain) => setIsolatedDomain(isolatedDomain === domain ? "" : domain)}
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
                        : `${fmtCompact(s.requests)}`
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
                  <span className="line-clamp-2 min-w-0 flex-1 text-foreground" title={a.message}>
                    {a.message}
                  </span>
                </div>
              ))}
              {(() => {
                const grouped = new Map<string, { repo: string; text: string; count: number }>();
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
        title="Top 10 Active Projects — Safe Logging & Telemetry Coverage"
        subtitle={
          projectsAudit
            ? `${projectsAudit.summary.structuredLoggingCount}/${projectsAudit.summary.totalProjects} structured · non-blocking & zero Durable Object write guardrails`
            : "Auditing top active projects for safe logging coverage"
        }
        right={
          <HubSegmented
            value={loggingFilter}
            onChange={setLoggingFilter}
            options={[
              { value: "all", label: `All (${auditedProjects.length})` },
              {
                value: "needs_setup",
                label: `Needs logging (${auditedProjects.filter((p) => p.logging.level !== "structured" || p.logging.missingFeatures.length > 0).length})`,
              },
              {
                value: "structured",
                label: `Structured (${auditedProjects.filter((p) => p.logging.level === "structured").length})`,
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
            <table className="w-full table-fixed border-collapse text-[11.5px]">
              <colgroup>
                <col className="w-[18%]" />
                <col className="w-[12%]" />
                <col className="w-[10%]" />
                <col className="w-[11%]" />
                <col className="w-[30%]" />
                <col className="w-[19%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
                  <th className="px-2 py-2 font-semibold">Project</th>
                  <th className="px-2 py-2 font-semibold">Logging</th>
                  <th className="px-2 py-2 font-semibold">CF Obs</th>
                  <th className="px-2 py-2 font-semibold">Async</th>
                  <th className="px-2 py-2 font-semibold">Safety Note</th>
                  <th className="px-2 py-2 text-right font-semibold">Add Safe Logging</th>
                </tr>
              </thead>
              <tbody>
                {filteredProjects.map((p) => {
                  const isCopied = copiedSlug === p.slug;
                  const levelMeta =
                    p.logging.level === "structured"
                      ? { label: "Structured", tone: "ok" as const }
                      : p.logging.level === "basic"
                        ? { label: "Basic", tone: "warn" as const }
                        : { label: "None", tone: "err" as const };
                  const hasCfRuntime =
                    p.workerNames.length > 0 || p.cloudflare.connected || p.kind === "worker";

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
                              {p.workerNames[0] ?? p.domains[0] ?? p.framework}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <HubBadge tone={levelMeta.tone}>{levelMeta.label}</HubBadge>
                      </td>
                      <td className="px-2 py-2">
                        {p.logging.cloudflareObservability ? (
                          <HubBadge tone="ok">On</HubBadge>
                        ) : hasCfRuntime ? (
                          <HubBadge tone="warn">Off</HubBadge>
                        ) : (
                          <HubBadge tone="neutral">Local</HubBadge>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {p.logging.nonBlocking ? (
                          <HubBadge tone="ok">Async</HubBadge>
                        ) : (
                          <HubBadge tone="warn">Check</HubBadge>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <span
                          className="block truncate text-[11px] text-muted-foreground"
                          title={p.logging.safetyNote}
                        >
                          {p.logging.safetyNote ||
                            "Keep logging async and off Durable Object storage."}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <HubButton
                            variant={isCopied ? "primary" : "outline"}
                            onClick={() => void handleQuickCopyLoggingPrompt(p)}
                          >
                            {isCopied ? <Check className="size-3" /> : <Copy className="size-3" />}
                            {isCopied ? "Copied" : "Copy Prompt"}
                          </HubButton>
                          <HubButton
                            onClick={() => setDrawerProject(p)}
                            title="Configure safe logging features"
                          >
                            <SlidersHorizontal className="size-3" />
                            Setup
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
                    onClick={() => setIsolatedDomain(isolatedDomain === s.domain ? "" : s.domain)}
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
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.uniques)}</td>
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

      <PromptCopyDrawer
        project={drawerProject}
        mode="logging"
        onClose={() => setDrawerProject(null)}
      />
    </HubPage>
  );
}
