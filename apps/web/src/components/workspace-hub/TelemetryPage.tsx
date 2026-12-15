import { useCallback, useEffect, useState } from "react";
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
  hubPost,
  type CloudflareSitesResponse,
  type FleetResponse,
  type SiteProbeResult,
  type SpendResponse,
} from "./hubApi";

export function TelemetryPage() {
  const [days, setDays] = useState(7);
  const [sitesData, setSitesData] = useState<CloudflareSitesResponse | null>(null);
  const [spendData, setSpendData] = useState<SpendResponse | null>(null);
  const [fleetData, setFleetData] = useState<FleetResponse | null>(null);
  const [probes, setProbes] = useState<Map<string, SiteProbeResult>>(() => new Map());
  const [probing, setProbing] = useState(false);
  const [isolatedDomain, setIsolatedDomain] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback((d: number, force = false) => {
    setError(null);
    const rf = force ? "&refresh=1" : "";
    const rfq = force ? "?refresh=1" : "";
    void hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}${rf}`)
      .then(setSitesData)
      .catch(() =>
        setError("Local data service unreachable on 127.0.0.1:3775. Run `bun tools/hub.ts serve` in customize."),
      );
    void hubGet<SpendResponse>(`/api/telemetry/spend${rfq}`).then(setSpendData).catch(() => {});
    void hubGet<FleetResponse>(`/api/telemetry/fleet${rfq}`).then(setFleetData).catch(() => {});
  }, []);

  useEffect(() => {
    void loadAll(days);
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
          <HubButton onClick={() => void loadAll(days)}>Refresh</HubButton>
        </>
      }
      statusLeft={
        sitesData
          ? `${sites.length} Cloudflare sites · ${fmtCompact(sitesData.totals.requests)} reqs · ${fmtBytes(sitesData.totals.bytes)} transferred · ${spendAnoms.length} spend alert${spendAnoms.length === 1 ? "" : "s"}`
          : "Loading site telemetry…"
      }
      statusRight={`Detroit: ${fmtDetroit(sitesData?.fetchedAt ?? new Date().toISOString())}`}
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
                const errPct = d.requests > 0 ? ((d.status4xx + d.status5xx) / d.requests) * 100 : 0;
                const state: "ok" | "warn" | "err" =
                  d.status5xx > 5 ? "err" : errPct > 15 ? "warn" : "ok";
                return {
                  date: d.date,
                  state,
                  title: `${d.date}: ${d.requests} reqs, ${d.status4xx} 4xx, ${d.status5xx} 5xx`,
                };
              });
              return (
                <HubStatusTimeline
                  key={s.zoneId}
                  domain={s.domain}
                  ticks={ticks}
                  rightText={probe ? (probe.ok ? `${probe.ttfbMs}ms` : "ERR") : `${s.errorRatePct}%`}
                  rightTone={probe ? (probe.ok ? "ok" : "err") : s.status5xx > 5 ? "err" : "muted"}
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
              {openIssues.slice(0, 4).map((iss, idx) => (
                <div
                  key={iss.id ?? idx}
                  className="flex items-start gap-2 rounded-md bg-muted/45 px-2 py-1 text-muted-foreground"
                >
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-foreground">
                    {iss.repo ?? "fleet"}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {iss.how ?? iss.where ?? iss.why ?? iss.fp ?? "Open issue"}
                  </span>
                  {iss.count ? <span className="shrink-0 tabular-nums">{iss.count}x</span> : null}
                </div>
              ))}
              {spendAnoms.length === 0 && openIssues.length === 0 ? (
                <div className="text-muted-foreground">All monitored budgets and services clear.</div>
              ) : null}
            </div>
          </div>
        </HubPanel>
      </div>

      <HubPanel
        title={`Active Sites & Edge Nodes (${sites.length} Domains)`}
        subtitle={
          sitesData
            ? `${fmtCompact(sitesData.totals.requests)} requests · ${fmtCompact(sitesData.totals.pageViews)} pageviews · ${fmtCompact(sitesData.totals.threats)} threats blocked`
            : "Loading Cloudflare zones…"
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
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.requests)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.pageViews)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.uniques)}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{s.cacheRatio.toFixed(1)}%</td>
                    <td className="px-2.5 py-2 text-right tabular-nums text-muted-foreground">
                      {fmtCompact(s.status4xx)} / {fmtCompact(s.status5xx)}
                    </td>
                    <td className={`rounded px-2.5 py-2 text-right tabular-nums ${errTone}`}>
                      {s.errorRatePct.toFixed(1)}%
                    </td>
                    <td className="px-2.5 py-2">
                      <HubSparkline
                        values={s.daily.map((d) => d.requests)}
                        color={SERIES_COLORS[idx % SERIES_COLORS.length]}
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
    </HubPage>
  );
}
