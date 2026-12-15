import { useCallback, useEffect, useState } from "react";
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

  const loadAll = useCallback(async (d: number) => {
    setError(null);
    const [sRes, spRes, flRes] = await Promise.allSettled([
      hubGet<CloudflareSitesResponse>(`/api/telemetry/sites?days=${d}`),
      hubGet<SpendResponse>("/api/telemetry/spend"),
      hubGet<FleetResponse>("/api/telemetry/fleet"),
    ]);
    if (sRes.status === "fulfilled") setSitesData(sRes.value);
    else setError("Local data server unreachable on 127.0.0.1:3775. Run `bun tools/hub.ts serve` in customize.");
    if (spRes.status === "fulfilled") setSpendData(spRes.value);
    if (flRes.status === "fulfilled") setFleetData(flRes.value);
  }, []);

  useEffect(() => {
    void loadAll(days);
  }, [days, loadAll]);

  const sites = sitesData?.sites ?? [];
  const topSites = sites.slice(0, 8);
  const labels = (sitesData?.dailyCombined ?? []).map((d) => d.date);
  const series = topSites.map((s, idx) => {
    const byDate = new Map(s.daily.map((d) => [d.date, d.requests]));
    const dimmed = isolatedDomain && isolatedDomain !== s.domain;
    return {
      name: s.domain,
      color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
      values: labels.map((lb) => byDate.get(lb) ?? 0),
      opacity: dimmed ? 0.16 : 0.94,
      width: isolatedDomain === s.domain ? 3 : 2,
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
    <SidebarInset className="flex h-full min-h-0 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold text-foreground">Telemetry</span>
          <span className="text-muted-foreground">/</span>
          <span className="text-muted-foreground">All {sites.length} sites, spend guardrails, and fleet health</span>
        </div>
        <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs">
            {[3, 7, 14, 30].map((d) => (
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
            disabled={probing}
            onClick={() => void handleProbe()}
            className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {probing ? "Probing…" : "Probe all sites"}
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
          {error ? (
            <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:col-span-7">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Multi-site traffic &amp; spike timeline ({days}d)</h2>
                  <p className="text-xs text-muted-foreground">Click any domain below to isolate its curve</p>
                </div>
                {isolatedDomain ? (
                  <button
                    type="button"
                    onClick={() => setIsolatedDomain("")}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    Show all
                  </button>
                ) : null}
              </div>

              <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-xs">
                {topSites.map((s, idx) => (
                  <button
                    key={s.domain}
                    type="button"
                    onClick={() => setIsolatedDomain(isolatedDomain === s.domain ? "" : s.domain)}
                    className={`inline-flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-muted ${
                      isolatedDomain && isolatedDomain !== s.domain ? "opacity-35" : ""
                    }`}
                  >
                    <span
                      className="size-2 rounded-full"
                      style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }}
                    />
                    <span className="text-foreground">{s.domain}</span>
                  </button>
                ))}
              </div>

              <MultiLineSvg labels={labels} series={series} height={224} peakTitle="Peak day requests" />
            </section>

            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:col-span-5">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Site status &amp; incident log</h2>
                <p className="text-xs text-muted-foreground">Daily error-health bars and active cloud guardrails</p>
              </div>

              <div className="flex flex-col gap-2">
                {sites.slice(0, 10).map((s) => {
                  const probe = probes.get(s.domain);
                  const ticks = s.daily.slice(-14);
                  return (
                    <div key={s.zoneId} className="grid grid-cols-[135px_minmax(0,1fr)_58px] items-center gap-2.5 text-xs">
                      <span className="truncate font-medium text-foreground" title={s.domain}>
                        {s.domain}
                      </span>
                      <div className="flex h-4 items-stretch gap-0.5">
                        {ticks.length === 0 ? (
                          <span className="flex-1 rounded-[2px] bg-border" />
                        ) : (
                          ticks.map((d) => {
                            const errPct = d.requests > 0 ? ((d.status4xx + d.status5xx) / d.requests) * 100 : 0;
                            const bg =
                              d.status5xx > 5
                                ? "bg-red-500"
                                : errPct > 15
                                  ? "bg-amber-500"
                                  : "bg-emerald-500";
                            return (
                              <span
                                key={d.date}
                                className={`flex-1 rounded-[2px] ${bg}`}
                                title={`${d.date}: ${d.requests} reqs, ${d.status4xx} 4xx, ${d.status5xx} 5xx`}
                              />
                            );
                          })
                        )}
                      </div>
                      <span
                        className={`text-right tabular-nums ${
                          probe && !probe.ok ? "font-semibold text-destructive" : "text-muted-foreground"
                        }`}
                      >
                        {probe ? (probe.ok ? `${probe.ttfbMs}ms` : "ERR") : `${s.errorRatePct}%`}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="border-t border-border pt-2.5">
                <div className="mb-1.5 text-xs font-semibold text-foreground">Active guardrails &amp; open fleet issues</div>
                <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto">
                  {spendAnoms.map((a) => (
                    <div
                      key={a.key}
                      className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs"
                    >
                      <div className="font-semibold text-destructive">{a.service}</div>
                      <div className="text-foreground/90">{a.message}</div>
                    </div>
                  ))}
                  {openIssues.slice(0, 5).map((iss, idx) => (
                    <div key={iss.id ?? idx} className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-xs">
                      <div className="font-semibold text-foreground">
                        {iss.repo ?? "fleet"} · {iss.kind ?? "issue"}
                        {iss.count ? ` (${iss.count}x)` : ""}
                      </div>
                      <div className="break-words text-muted-foreground">
                        {(iss.how ?? iss.where ?? iss.why ?? iss.fp ?? "Open issue").slice(0, 140)}
                      </div>
                    </div>
                  ))}
                  {spendAnoms.length === 0 && openIssues.length === 0 ? (
                    <div className="text-xs text-muted-foreground">No active spend anomalies or open issues.</div>
                  ) : null}
                </div>
              </div>
            </section>
          </div>

          <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">All sites &amp; edge telemetry ({sites.length} domains)</h2>
              <p className="text-xs text-muted-foreground">
                {sitesData
                  ? `${fmtCompact(sitesData.totals.requests)} requests · ${fmtBytes(sitesData.totals.bytes)} transferred · ${fmtCompact(sitesData.totals.threats)} threats blocked`
                  : "Loading Cloudflare zones…"}
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="px-2.5 py-2 font-semibold">Domain</th>
                    <th className="px-2.5 py-2 font-semibold">HTTP probe</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Requests</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Pageviews</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Cache %</th>
                    <th className="px-2.5 py-2 text-right font-semibold">4xx / 5xx</th>
                    <th className="px-2.5 py-2 text-right font-semibold">Error %</th>
                    <th className="px-2.5 py-2 font-semibold">Trend</th>
                    <th className="px-2.5 py-2 font-semibold">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {sites.map((s, idx) => {
                    const probe = probes.get(s.domain);
                    return (
                      <tr key={s.zoneId} className="border-b border-border/60 last:border-0 hover:bg-muted/30">
                        <td className="px-2.5 py-2 font-medium text-foreground">
                          <a href={`https://${s.domain}`} target="_blank" rel="noreferrer" className="hover:underline">
                            {s.domain}
                          </a>
                        </td>
                        <td className="px-2.5 py-2 tabular-nums">
                          {probe ? (
                            probe.ok ? (
                              <span>
                                {probe.status} · {probe.ttfbMs}ms
                              </span>
                            ) : (
                              <span className="rounded bg-destructive/15 px-1.5 py-0.5 font-semibold text-destructive">
                                {probe.status ?? "Fail"} · {probe.ttfbMs}ms
                              </span>
                            )
                          ) : (
                            <span className="text-muted-foreground">Not probed</span>
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.requests)}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{fmtCompact(s.pageViews)}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{s.cacheRatio.toFixed(1)}%</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">
                          {fmtCompact(s.status4xx)} / {fmtCompact(s.status5xx)}
                        </td>
                        <td
                          className={`px-2.5 py-2 text-right tabular-nums ${
                            s.status5xx > 10
                              ? "font-semibold text-destructive"
                              : s.errorRatePct > 20
                                ? "font-semibold text-amber-600 dark:text-amber-400"
                                : ""
                          }`}
                        >
                          {s.errorRatePct.toFixed(1)}%
                        </td>
                        <td className="px-2.5 py-2">
                          <SparklineSvg
                            values={s.daily.map((d) => d.requests)}
                            color={SERIES_COLORS[idx % SERIES_COLORS.length]}
                          />
                        </td>
                        <td className="px-2.5 py-2">
                          {s.databuddyWebsiteId ? (
                            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                              Databuddy
                            </span>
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
          </section>
        </div>
      </div>
    </SidebarInset>
  );
}
