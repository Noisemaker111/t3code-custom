import { Fragment, useEffect, useState } from "react";
import { HubBadge, HubKpiCard, HubPanel, HubSegmented } from "./ui";
import { fmtCompact, fmtDetroit, hubGet, hubPeek, type FleetReportResponse } from "./hubApi";

// Every project and repo: latency percentiles per operation, status and outages from a prober that
// runs off this PC, last deploy, usage, errors and spend. tokens-and-context tools/telemetry builds
// the report; the customize hub serves it.

const PATH = "/api/telemetry/fleet-report";
const REFRESH_MS = 30_000;
const STALE_MS = 10 * 60_000;

type Project = FleetReportResponse["projects"][number];
type Span = "1h" | "24h" | "7d";
type Scope = "projects" | "down" | "repos";
type Stats = NonNullable<Project["latency"][number]["windows"]["1h"]>;

export function fmtMs(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
  return `${ms >= 10 ? Math.round(ms) : ms.toFixed(1)}ms`;
}

function fmtLength(seconds: number): string {
  if (seconds >= 86_400) return `${(seconds / 86_400).toFixed(1)}d`;
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

const fmtPct = (pct: number) => (pct === 100 ? "100%" : `${pct.toFixed(pct > 99 ? 2 : 1)}%`);
const fmtRate = (stats: Stats) =>
  stats.perHour >= 10
    ? `${fmtCompact(Math.round(stats.perHour))}/h`
    : `${stats.perHour.toFixed(1)}/h`;

/** The first operation with data in the window; the report puts the one that matters first. */
function keyOp(project: Project, span: Span) {
  return project.latency.find((op) => op.windows[span]);
}

const isDown = (project: Project) => project.uptime?.up === false;

function StatsCells({ stats }: { stats: Stats }) {
  return (
    <>
      {[stats.p25, stats.p50, stats.p90, stats.p99, stats.max].map((value, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- five fixed percentile columns
        <td key={i} className="px-1.5 py-2 text-right tabular-nums text-foreground">
          {fmtMs(value)}
        </td>
      ))}
      <td className="px-1.5 py-2 text-right tabular-nums text-muted-foreground">
        {fmtCompact(stats.n)}
      </td>
      <td
        className={`px-1.5 py-2 text-right tabular-nums ${stats.errorRate >= 0.01 ? "text-destructive" : "text-muted-foreground"}`}
      >
        {(stats.errorRate * 100).toFixed(stats.errorRate && stats.errorRate < 0.001 ? 2 : 1)}%
      </td>
      <td className="px-1.5 py-2 text-right tabular-nums text-muted-foreground">
        {fmtRate(stats)}
      </td>
    </>
  );
}

const STAT_HEADS = ["p25", "p50", "p90", "p99", "max", "count", "errors", "rate"];

function Status({ project }: { project: Project }) {
  const uptime = project.uptime;
  if (!uptime) {
    return (
      <>
        {project.retired.length ? <HubBadge>retired</HubBadge> : null}
        <div className="max-w-[230px] text-2xs text-muted-foreground">{project.reasons.uptime}</div>
      </>
    );
  }
  const open = uptime.outages.find((o) => o.end === null);
  const found = uptime.foundDown.find((f) => f.until === null);
  return (
    <>
      <HubBadge tone={uptime.up ? "ok" : "err"}>{uptime.up ? "up" : "down"}</HubBadge>
      {open ? (
        <div className="mt-0.5 max-w-[230px] truncate text-2xs text-destructive">
          {open.target} since {fmtDetroit(open.start)}
        </div>
      ) : null}
      {found ? (
        <div className="mt-0.5 max-w-[230px] text-2xs text-destructive">
          {found.target}: already down when watching began, {fmtDetroit(found.since)}
        </div>
      ) : null}
    </>
  );
}

function UptimeCell({ project }: { project: Project }) {
  const uptime = project.uptime;
  if (!uptime) return <span className="text-muted-foreground">not watched</span>;
  return (
    <>
      {(["24h", "7d", "30d"] as const).map((window) => {
        const figure = uptime.windows[window];
        // A window barely watched is greyed and says how little its figure rests on.
        return figure.complete ? (
          <div key={window} className="tabular-nums text-foreground">
            {window} {fmtPct(figure.pct)}
          </div>
        ) : (
          <div key={window} className="text-2xs tabular-nums text-muted-foreground">
            {fmtPct(figure.pct)} · {fmtLength(figure.watchedSeconds)} of {window} watched
          </div>
        );
      })}
      <div className="text-2xs text-muted-foreground">
        {uptime.outages.length} {uptime.outages.length === 1 ? "outage" : "outages"}
      </div>
    </>
  );
}

function Counts({ title, rows }: { title: string; rows: Array<{ label: string; count: number }> }) {
  if (!rows.length) return null;
  return (
    <div className="min-w-[220px]">
      <div className="font-semibold text-foreground">{title}</div>
      {rows.map((row) => (
        <div key={row.label} className="flex justify-between gap-4 text-muted-foreground">
          <span className="truncate">{row.label}</span>
          <span className="tabular-nums">{fmtCompact(row.count)}</span>
        </div>
      ))}
    </div>
  );
}

function Details({ project }: { project: Project }) {
  const uptime = project.uptime;
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-muted/40 p-3 text-xs">
      {project.latency.length ? (
        <table className="w-full text-left">
          <thead className="text-2xs text-muted-foreground">
            <tr>
              <th className="px-1.5 py-1 font-medium">Operation</th>
              <th className="px-1.5 py-1 font-medium">Window</th>
              {STAT_HEADS.map((head) => (
                <th key={head} className="px-1.5 py-1 text-right font-medium">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {project.latency.map((op) =>
              (["1h", "24h", "7d"] as const).map((window) => {
                const stats = op.windows[window];
                return stats ? (
                  <tr key={`${op.source}/${op.op}/${window}`} className="border-t border-border/50">
                    <td className="px-1.5 py-1">
                      <span className="text-foreground">{op.op}</span>{" "}
                      <span className="text-2xs text-muted-foreground">{op.source}</span>
                    </td>
                    <td className="px-1.5 py-1 text-muted-foreground">{window}</td>
                    <StatsCells stats={stats} />
                  </tr>
                ) : null;
              }),
            )}
          </tbody>
        </table>
      ) : (
        <div className="text-muted-foreground">{project.reasons.latency}</div>
      )}
      {uptime ? (
        <div className="flex flex-wrap gap-6">
          <div>
            <div className="font-semibold text-foreground">Watched</div>
            {uptime.targets.map((target) => (
              <div key={target.name} className="text-muted-foreground">
                <span className={target.up ? "" : "text-destructive"}>
                  {target.up ? "up" : "down"}
                </span>{" "}
                {target.name} · {target.detail}
              </div>
            ))}
          </div>
          <div>
            <div className="font-semibold text-foreground">
              Outages, last 30 days (history starts {fmtDetroit(uptime.since)})
            </div>
            {uptime.outages.length ? (
              uptime.outages.slice(0, 12).map((o) => (
                <div key={`${o.target}/${o.start}`} className="text-muted-foreground">
                  {o.target}: {fmtDetroit(o.start)} to {o.end ? fmtDetroit(o.end) : "now"} ·{" "}
                  {fmtLength(o.seconds)} · {o.reason}
                </div>
              ))
            ) : (
              <div className="text-muted-foreground">None</div>
            )}
          </div>
          {uptime.foundDown.length ? (
            <div>
              <div className="font-semibold text-foreground">
                Already down when watching began (not counted as outages)
              </div>
              {uptime.foundDown.map((f) => (
                <div key={f.target} className="text-muted-foreground">
                  {f.target}: first seen {fmtDetroit(f.since)},{" "}
                  {f.until ? `back ${fmtDetroit(f.until)}` : "still down"} · {f.reason}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-6">
        <Counts title="Usage" rows={project.usage} />
        <Counts title="Errors by kind, 7 days" rows={project.errors} />
        {project.spend.length ? (
          <div className="min-w-[220px]">
            <div className="font-semibold text-foreground">AI spend</div>
            {project.spend.map((row) => (
              <div key={row.feature} className="flex justify-between gap-4 text-muted-foreground">
                <span>
                  {row.feature}, {row.window}
                </span>
                <span className="tabular-nums">${fmtCompact(Math.round(row.usd))}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function FleetProjectsPanel({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<FleetReportResponse | null>(() =>
    hubPeek<FleetReportResponse>(PATH),
  );
  const [hubDown, setHubDown] = useState(false);
  const [span, setSpan] = useState<Span>("24h");
  const [scope, setScope] = useState<Scope>("projects");
  const [openProject, setOpenProject] = useState<string | null>(null);
  const [now, setNow] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the local workspace hub, which serves the fleet report file.
  useEffect(() => {
    let active = true;
    const load = (force: boolean) => {
      void hubGet<FleetReportResponse>(PATH, { force })
        .then((res) => {
          if (!active) return;
          setHubDown(false);
          setData(res);
          setNow(Date.now());
        })
        .catch(() => {
          if (active) setHubDown(true);
        });
    };
    load(refreshKey > 0);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [refreshKey]);

  const all = data?.projects ?? [];
  // Three timed samples in some window, the same bar the coverage check holds.
  const measured = all.filter((p) =>
    p.latency.some((op) => Object.values(op.windows).some((stats) => stats.n >= 3)),
  );
  const watched = all.filter((p) => p.uptime);
  const down = watched.filter(isDown);
  const openOutages = watched.flatMap((p) => p.uptime!.outages.filter((o) => o.end === null));
  const foundDown = watched.flatMap((p) => p.uptime!.foundDown.filter((f) => f.until === null));
  const retired = all.filter((p) => !p.uptime && p.retired.length);
  const shown = (
    scope === "down" ? down : all.filter((p) => p.inT3 === (scope === "projects"))
  ).toSorted(
    (a, b) =>
      Number(isDown(b)) - Number(isDown(a)) ||
      (keyOp(b, span)?.windows[span]?.n ?? 0) - (keyOp(a, span)?.windows[span]?.n ?? 0) ||
      a.project.localeCompare(b.project),
  );
  const stale = data?.generatedAt ? now - Date.parse(data.generatedAt) > STALE_MS : false;

  return (
    <>
      {hubDown && !data ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
          Fleet telemetry unreachable on 127.0.0.1:3775 (customize hub).
        </div>
      ) : null}
      {stale ? (
        <div className="rounded-xl border border-warning/40 bg-warning-surface px-4 py-2.5 text-xs">
          These numbers are old: the report was last built {fmtDetroit(data!.generatedAt)}.
        </div>
      ) : null}
      {data?.notes.map((note) => (
        <div
          key={note}
          className="rounded-xl border border-warning/40 bg-warning-surface px-4 py-2.5 text-xs"
        >
          {note}
        </div>
      ))}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <HubKpiCard
          label="With latency measured"
          value={`${measured.length}/${all.length}`}
          sub="the rest say why"
        />
        <HubKpiCard
          label="Watched from outside"
          value={`${watched.length}/${all.length}`}
          sub={`the rest run nothing${retired.length ? `, ${retired.length} retired` : ""}`}
        />
        <HubKpiCard
          label="Up right now"
          value={`${watched.length - down.length}/${watched.length}`}
          sub={down.length ? `${down.length} down` : "nothing down"}
          tone={down.length ? "err" : "default"}
        />
        <HubKpiCard
          label="Open outages"
          value={`${openOutages.length}`}
          sub={`plus ${foundDown.length} already down when watching began`}
          tone={openOutages.length ? "err" : "default"}
        />
      </div>
      <HubPanel
        title="Every project and repo"
        subtitle={
          data?.generatedAt
            ? `Built ${fmtDetroit(data.generatedAt)} · uptime is 24h · 7d · 30d of the time watched · select a row for every operation and outage`
            : "Reading the fleet report…"
        }
        right={
          <>
            <HubSegmented
              value={scope}
              onChange={setScope}
              options={[
                { value: "projects", label: `Projects ${all.filter((p) => p.inT3).length}` },
                { value: "down", label: `Down ${down.length}` },
                { value: "repos", label: `Other repos ${all.filter((p) => !p.inT3).length}` },
              ]}
            />
            <HubSegmented
              value={span}
              onChange={setSpan}
              options={[
                { value: "1h", label: "1h" },
                { value: "24h", label: "24h" },
                { value: "7d", label: "7d" },
              ]}
            />
          </>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left text-xs">
            <thead className="text-2xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-2 py-1.5 font-medium">Project</th>
                <th className="px-2 py-1.5 font-medium">Status</th>
                <th className="px-2 py-1.5 font-medium">Uptime</th>
                <th className="px-2 py-1.5 font-medium">Key operation</th>
                {STAT_HEADS.map((head) => (
                  <th key={head} className="px-1.5 py-1.5 text-right font-medium">
                    {head}
                  </th>
                ))}
                <th className="px-2 py-1.5 font-medium">Last deploy</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => {
                const op = keyOp(p, span);
                const ownRows = p.latency.filter((o) => o.row && o !== op && o.windows[span]);
                const open = openProject === p.project;
                return (
                  <Fragment key={p.project}>
                    <tr className="border-b border-border/60 align-top">
                      <td className="px-2 py-2">
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() => setOpenProject(open ? null : p.project)}
                          className="cursor-pointer text-left font-semibold text-foreground hover:underline"
                        >
                          {p.project}
                        </button>
                      </td>
                      <td className="px-2 py-2">
                        <Status project={p} />
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <UptimeCell project={p} />
                      </td>
                      {op ? (
                        <>
                          <td className="max-w-[210px] px-2 py-2">
                            <div className="truncate text-foreground">{op.op}</div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {op.source}
                            </div>
                          </td>
                          <StatsCells stats={op.windows[span]!} />
                        </>
                      ) : (
                        <td colSpan={9} className="px-2 py-2 text-muted-foreground">
                          {p.reasons.latency ?? `Nothing timed in the last ${span}.`}
                        </td>
                      )}
                      <td className="px-2 py-2">
                        {p.deploy ? (
                          <>
                            <div className="text-foreground">{fmtDetroit(p.deploy.at)}</div>
                            <div className="max-w-[190px] truncate text-2xs text-muted-foreground">
                              {p.deploy.version} · {p.deploy.how}
                            </div>
                          </>
                        ) : (
                          <span className="text-2xs text-muted-foreground">{p.reasons.deploy}</span>
                        )}
                      </td>
                    </tr>
                    {ownRows.map((own) => (
                      <tr key={own.op} className="border-b border-border/60">
                        <td colSpan={3} className="px-2 py-1.5 text-right text-muted-foreground">
                          {p.project}
                        </td>
                        <td className="px-2 py-1.5 text-foreground">{own.op}</td>
                        <StatsCells stats={own.windows[span]!} />
                        <td />
                      </tr>
                    ))}
                    {open ? (
                      <tr>
                        <td colSpan={13} className="px-2 pb-3 pt-1">
                          <Details project={p} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </HubPanel>
    </>
  );
}
