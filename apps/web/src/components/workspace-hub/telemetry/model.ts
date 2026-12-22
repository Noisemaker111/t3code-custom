// Joins the fleet report (window totals) with the fleet series (history) into one row per project.
import type { FleetReportResponse } from "../hubApi";
import { pct, sum, last } from "./format";
import type {
  FleetSeries,
  ProjectSeries,
  RumSeries,
  SiteSeries,
  WorkerSeries,
  HourOp,
} from "./types";

export const HOURS = 168;
export const HOUR_MS = 3_600_000;

export type ReportProject = FleetReportResponse["projects"][number];
export type Window = "1h" | "24h" | "7d";
export type Tone = "err" | "warn" | "ok" | "none";

/** Sources that time something people or programs wait on, as opposed to our own builds and checks. */
const SERVING = new Set([
  "Cloudflare analytics",
  "ARK server heartbeats",
  "T3 server traces",
  "Ettin telemetry",
  "app events",
  "OpenARK client reports",
  "outside prober",
  "PC health check",
]);

export interface Hours {
  n: number[];
  err: number[];
  p50: Array<number | null>;
  p90: Array<number | null>;
  p99: Array<number | null>;
}

export interface Row {
  name: string;
  group: "live" | "code" | "quiet";
  tone: Tone;
  /** One plain line per thing that is wrong, worst first. */
  problems: string[];
  report: ReportProject;
  series: ProjectSeries | null;
  workers: WorkerSeries[];
  sites: SiteSeries[];
  rum: RumSeries[];
  main: {
    op: string;
    source: string;
    window: Window;
    n: number;
    p25: number;
    p50: number;
    p90: number;
    p99: number;
    max: number;
    errorRate: number;
  } | null;
  /** Hourly history of the main operation, over the shared hour axis. */
  hours: Hours | null;
  uptime30: number | null;
  visits7: number | null;
  requests7: number | null;
  runs24: number;
  deployAt: number | null;
  commits30: number[];
  checks7: { passed: number; failed: number };
}

export interface Fleet {
  now: number;
  generatedAt: number | null;
  hourStart: number;
  days: string[];
  bins: number[];
  rows: Row[];
  report: FleetReportResponse;
  series: FleetSeries | null;
  sites: SiteSeries[];
  rum: RumSeries[];
  workers: WorkerSeries[];
}

const zeros = () => Array.from({ length: HOURS }, () => 0);
const nulls = () => Array.from({ length: HOURS }, (): number | null => null);

export function emptyHours(): Hours {
  return { n: zeros(), err: zeros(), p50: nulls(), p90: nulls(), p99: nulls() };
}

/** Counts add; a percentile cannot, so the busiest source in each hour speaks for it. */
export function mergeHours(list: ReadonlyArray<Hours | WorkerSeries | HourOp>): Hours | null {
  if (list.length === 0) return null;
  const out = emptyHours();
  for (let h = 0; h < HOURS; h++) {
    let busiest = 0;
    for (const s of list) {
      const n = s.n[h] ?? 0;
      out.n[h]! += n;
      out.err[h]! += s.err[h] ?? 0;
      if (s.p50[h] !== null && s.p50[h] !== undefined && n >= busiest) {
        busiest = n;
        out.p50[h] = s.p50[h]!;
        out.p90[h] = s.p90[h] ?? null;
        out.p99[h] = s.p99[h] ?? null;
      }
    }
  }
  return out;
}

const isInfra = (script: string) => /(-state(-store)?$)|(-preview)|(-test-)/.test(script);

function mainOp(report: ReportProject): Row["main"] {
  for (const window of ["24h", "7d"] as const) {
    const op = report.latency.find((o) => o.windows[window]);
    const stats = op?.windows[window];
    if (op && stats) return { op: op.op, source: op.source, window, ...stats };
  }
  return null;
}

/** The hourly history that belongs to the report's main operation. */
function mainHours(
  main: Row["main"],
  series: ProjectSeries | null,
  workers: WorkerSeries[],
): Hours | null {
  if (!main) return mergeHours(workers);
  if (main.source === "Cloudflare analytics") {
    const api = main.op === "production API requests";
    const mine = workers.filter(
      (w) => !isInfra(w.script) && (api ? /(^|-)api(-|$)/.test(w.name) : true),
    );
    return mergeHours(mine);
  }
  const op = series?.ops.find((o) => o.op === main.op && o.source === main.source);
  if (op) return mergeHours([op]);
  const probe = series?.probes.find((p) => main.op.endsWith(p.target));
  if (!probe) return null;
  return { n: probe.n, err: probe.fail, p50: probe.p50, p90: nulls(), p99: probe.max };
}

function problemsOf(
  report: ReportProject,
  checks: Row["checks7"],
): { tone: Tone; problems: string[] } {
  const problems: string[] = [];
  let tone: Tone = "none";
  if (report.uptime) tone = "ok";
  if (report.uptime && !report.uptime.up) {
    tone = "err";
    for (const t of report.uptime.targets.filter((x) => !x.up)) {
      const before = report.uptime.foundDown.some((f) => f.target === t.name && !f.until);
      problems.push(`${t.name} down${before ? " since before watching began" : ""}: ${t.detail}`);
    }
  }
  for (const op of report.latency) {
    const stats = op.windows["24h"] ?? op.windows["7d"];
    if (!stats || !SERVING.has(op.source) || stats.errors < 3 || stats.errorRate < 0.01) continue;
    // A target already listed as down needs no second line for its failing probes.
    if (report.uptime?.targets.some((t) => !t.up && op.op.endsWith(t.name))) continue;
    if (tone !== "err") tone = "warn";
    problems.push(`${op.op}: ${pct(stats.errorRate)} errors`);
  }
  const total = checks.passed + checks.failed;
  if (checks.failed >= 5 && checks.failed / total >= 0.25) {
    if (tone !== "err") tone = "warn";
    problems.push(`${checks.failed} of ${total} trunk checks failed in 7d`);
  }
  if (tone === "none" && report.latency.length) tone = "ok";
  return { tone, problems };
}

const emptySeriesProjects = new Map<string, ProjectSeries>();

export function buildFleet(
  report: FleetReportResponse,
  series: FleetSeries | null,
  now: number,
): Fleet {
  const byName = series ? new Map(series.projects.map((p) => [p.project, p])) : emptySeriesProjects;
  const workers = series?.cloudflare?.workers ?? [];
  const sites = series?.cloudflare?.sites ?? [];
  const rum = series?.cloudflare?.rum ?? [];

  const rows = report.projects.map((p): Row => {
    const s = byName.get(p.project) ?? null;
    const mine = workers.filter((w) => w.project === p.project);
    const mySites = sites.filter((x) => x.project === p.project);
    const myRum = rum.filter((x) => x.project === p.project);
    const main = mainOp(p);
    const checks7 = {
      passed: sum(last(s?.checks.passed ?? [], 7)),
      failed: sum(last(s?.checks.failed ?? [], 7)),
    };
    const { tone, problems } = problemsOf(p, checks7);
    const hours = mainHours(main, s, mine);
    const live = mine.filter((w) => !isInfra(w.script));
    return {
      name: p.project,
      group: p.uptime ? "live" : p.inT3 || p.latency.length ? "code" : "quiet",
      tone,
      problems,
      report: p,
      series: s,
      workers: mine,
      sites: mySites,
      rum: myRum,
      main,
      hours,
      uptime30: p.uptime ? p.uptime.windows["30d"].pct / 100 : null,
      visits7: myRum.length ? sum(myRum.flatMap((r) => last(r.visits, 7))) : null,
      requests7: mySites.length
        ? sum(mySites.flatMap((x) => last(x.requests, 7)))
        : live.length
          ? sum(live.flatMap((w) => last(w.dayN, 7)))
          : null,
      runs24: hours ? sum(last(hours.n, 24)) : (main?.n ?? 0),
      deployAt: p.deploy ? Date.parse(p.deploy.at) : null,
      commits30: s?.commits ?? [],
      checks7,
    };
  });

  const weight: Record<Tone, number> = { err: 0, warn: 1, ok: 2, none: 3 };
  const rank = { live: 0, code: 1, quiet: 2 };
  rows.sort(
    (a, b) =>
      rank[a.group] - rank[b.group] ||
      weight[a.tone] - weight[b.tone] ||
      (b.requests7 ?? 0) - (a.requests7 ?? 0) ||
      (b.main?.n ?? 0) - (a.main?.n ?? 0) ||
      a.name.localeCompare(b.name),
  );

  return {
    now,
    generatedAt: report.generatedAt ? Date.parse(report.generatedAt) : null,
    hourStart: series?.hourStart ?? Math.floor(now / HOUR_MS) * HOUR_MS - (HOURS - 1) * HOUR_MS,
    days: series?.days ?? [],
    bins: series?.bins ?? [],
    rows,
    report,
    series,
    sites,
    rum,
    workers,
  };
}

/** Sums one daily column over many owners, keeping the day axis. */
export function addDays(lists: ReadonlyArray<ReadonlyArray<number>>, length = 30): number[] {
  return Array.from({ length }, (_, i) => lists.reduce((total, list) => total + (list[i] ?? 0), 0));
}

export function mergeRanked(
  lists: ReadonlyArray<ReadonlyArray<[string, number]>>,
  limit = 10,
): Array<[string, number]> {
  const totals = new Map<string, number>();
  for (const list of lists) {
    for (const [label, value] of list) totals.set(label, (totals.get(label) ?? 0) + value);
  }
  return [...totals].toSorted((a, b) => b[1] - a[1]).slice(0, limit);
}
