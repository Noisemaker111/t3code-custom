// What a detail pane draws: one project, or every project added together. Counts add across
// owners; percentiles never do, so anything timed keeps its own owner's name.
import type {
  Edge,
  FleetEventRow,
  RumSeries,
  SiteSeries,
  WorkerSeries,
} from "@t3tools/shared/telemetrySections";

import { last, sum } from "./format";
import type { Mark } from "./charts";
import {
  addDays,
  HOUR_MS,
  mergeHours,
  mergeRanked,
  type Fleet,
  type Hours,
  type Row,
} from "./model";

export type Range = 24 | 72 | 168;

export interface OpRow {
  project: string;
  op: string;
  source: string;
  lastAt: string;
  windows: Row["report"]["latency"][number]["windows"];
}

export interface WebTotals {
  requests: number[];
  pageViews: number[];
  uniques: number[];
  bytes: number[];
  cachedBytes: number[];
  threats: number[];
  e4: number[];
  e5: number[];
  countries: Array<[string, number]>;
  hourly: { times: number[]; requests: number[]; pageViews: number[]; uniques: number[] };
}

export interface Subject {
  name: string;
  row: Row | null;
  rows: Row[];
  hours: Hours | null;
  /** Start of each of the 168 hourly buckets. */
  times: number[];
  days: string[];
  ops: OpRow[];
  histograms: Array<{ project: string; op: string; hist: number[]; n: number }>;
  probes: Array<{
    project: string;
    target: string;
    up: boolean;
    detail: string;
    /** Response time of the latest check. */
    ms: number | null;
    series: Hours | null;
    fail: number[];
    n: number[];
  }>;
  outages: Array<{
    project: string;
    target: string;
    start: number;
    end: number | null;
    seconds: number;
    reason: string;
  }>;
  events: Array<FleetEventRow & { project: string }>;
  marks: Mark[];
  commits: number[];
  checks: { passed: number[]; failed: number[] };
  jobs: { ok: number[]; failed: number[]; minutes: number[]; hosts: Array<[string, number]> };
  agents: { n: number[]; models: Array<[string, number]> };
  errors: Array<[string, number]>;
  usage: Array<[string, number]>;
  workers: WorkerSeries[];
  sites: SiteSeries[];
  web: WebTotals | null;
  edge: Edge | null;
  rum: RumSeries[];
  visits: { loads: number[]; visits: number[] } | null;
  audience: {
    referrers: Array<[string, number]>;
    pages: Array<[string, number]>;
    countries: Array<[string, number]>;
    devices: Array<[string, number]>;
    browsers: Array<[string, number]>;
    systems: Array<[string, number]>;
  } | null;
  spend: Array<{ provider: string; usd: number[]; tokens: number[] }>;
  deploys: Array<{ project: string; at: number; how: string; version: string }>;
  missing: Array<{ what: string; why: string }>;
}

function webTotals(sites: SiteSeries[]): WebTotals | null {
  if (sites.length === 0) return null;
  const days = (pick: (s: SiteSeries) => number[]) => addDays(sites.map(pick));
  const length = sites[0]!.hourly?.requests.length ?? 72;
  const start = sites[0]!.hourly?.start ?? 0;
  return {
    requests: days((s) => s.requests),
    pageViews: days((s) => s.pageViews),
    uniques: days((s) => s.uniques),
    bytes: days((s) => s.bytes),
    cachedBytes: days((s) => s.cachedBytes),
    threats: days((s) => s.threats),
    e4: days((s) => s.e4),
    e5: days((s) => s.e5),
    countries: mergeRanked(sites.map((s) => s.countries)),
    hourly: {
      times: Array.from({ length }, (_, i) => start + i * HOUR_MS),
      requests: addDays(
        sites.map((s) => s.hourly?.requests ?? []),
        length,
      ),
      pageViews: addDays(
        sites.map((s) => s.hourly?.pageViews ?? []),
        length,
      ),
      uniques: addDays(
        sites.map((s) => s.hourly?.uniques ?? []),
        length,
      ),
    },
  };
}

const EDGE_KEYS = [
  "countries",
  "paths",
  "status",
  "cache",
  "devices",
  "browsers",
  "systems",
] as const;

function edgeTotals(sites: SiteSeries[]): Edge | null {
  if (sites.length === 0) return null;
  return Object.fromEntries(
    EDGE_KEYS.map((key) => [key, mergeRanked(sites.map((s) => s.edge[key]))]),
  ) as unknown as Edge;
}

export function buildSubject(fleet: Fleet, row: Row | null): Subject {
  const rows = row ? [row] : fleet.rows;
  const times = Array.from({ length: 168 }, (_, i) => fleet.hourStart + i * HOUR_MS);
  const series = rows.flatMap((r) => (r.series ? [r.series] : []));
  const sites = row ? row.sites : fleet.sites;
  const rum = row ? row.rum : fleet.rum;
  const workers = row ? row.workers : fleet.workers;

  const ops = rows.flatMap((r) =>
    r.report.latency.map((o) => ({
      project: r.name,
      op: o.op,
      source: o.source,
      lastAt: o.lastAt,
      windows: o.windows,
    })),
  );
  const probes = rows.flatMap((r) =>
    (r.report.uptime?.targets ?? []).map((t) => {
      const p = r.series?.probes.find((x) => x.target === t.name);
      return {
        project: r.name,
        target: t.name,
        up: t.up,
        detail: t.detail,
        ms: t.ms ?? p?.p50.findLast((v) => v !== null) ?? null,
        series: p
          ? { n: p.n, err: p.fail, p50: p.p50, p90: p.p50.map(() => null), p99: p.max }
          : null,
        fail: p?.fail ?? [],
        n: p?.n ?? [],
      };
    }),
  );
  const outages = rows
    .flatMap((r) =>
      (r.report.uptime?.outages ?? []).map((o) => ({
        project: r.name,
        target: o.target,
        start: Date.parse(o.start),
        end: o.end ? Date.parse(o.end) : null,
        seconds: o.seconds,
        reason: o.reason,
      })),
    )
    .toSorted((a, b) => b.start - a.start);
  const deploys = [
    ...workers.flatMap((w) =>
      w.deploys.map((at) => ({
        project: w.project ?? w.name,
        at,
        how: "Cloudflare deploy",
        version: w.name,
      })),
    ),
    ...rows.flatMap((r) =>
      r.report.deploy && r.deployAt
        ? [
            {
              project: r.name,
              at: r.deployAt,
              how: r.report.deploy.how,
              version: r.report.deploy.version,
            },
          ]
        : [],
    ),
  ]
    .filter(
      (d, i, all) =>
        all.findIndex((x) => x.project === d.project && Math.abs(x.at - d.at) < 60_000) === i,
    )
    .toSorted((a, b) => b.at - a.at);
  const events = rows
    .flatMap((r) => (r.series?.events ?? []).map((e) => ({ ...e, project: r.name })))
    .toSorted((a, b) => b.at - a.at)
    .slice(0, 200);
  const marks: Mark[] = [
    ...(row
      ? deploys.map((d): Mark => ({ at: d.at, kind: "deploy", label: `deploy ${d.version}` }))
      : []),
    ...outages.map((o): Mark => ({ at: o.start, kind: "outage", label: `${o.target} down` })),
  ];

  const hourSources = row
    ? row.hours
      ? [row.hours]
      : []
    : fleet.rows.flatMap((r) => (r.hours && r.main?.source !== "outside prober" ? [r.hours] : []));
  const merged = mergeHours(hourSources);
  // Across the whole fleet a percentile belongs to nobody, so only counts survive the merge.
  const hours =
    merged && !row
      ? {
          ...merged,
          p50: merged.p50.map(() => null),
          p90: merged.p90.map(() => null),
          p99: merged.p99.map(() => null),
        }
      : merged;

  const errors = mergeRanked(
    rows.map((r) =>
      r.report.errors.map((e): [string, number] => [
        row ? e.label : `${r.name}: ${e.label}`,
        e.count,
      ]),
    ),
  );
  const usage = mergeRanked(
    rows.map((r) =>
      r.report.usage.map((u): [string, number] => [
        row ? u.label : `${r.name}: ${u.label}`,
        u.count,
      ]),
    ),
    12,
  );

  const missing: Subject["missing"] = [];
  if (row) {
    for (const [what, why] of Object.entries(row.report.reasons)) {
      if (why) missing.push({ what, why });
    }
    if (!row.sites.length)
      missing.push({ what: "site traffic", why: "No Cloudflare zone of its own." });
    if (!row.rum.length)
      missing.push({ what: "visitors", why: "No page reports to Web Analytics." });
    if (!row.workers.length)
      missing.push({ what: "request timing", why: "No Cloudflare Worker serves it." });
    if (!row.report.uptime && !row.report.reasons.uptime) {
      missing.push({ what: "uptime", why: "Nothing of it is probed from outside." });
    }
    if (!row.series?.agentTasks.n.some(Boolean)) {
      missing.push({ what: "agent tasks", why: "None routed to it in 30d." });
    }
  }

  return {
    name: row?.name ?? "All projects",
    row,
    rows,
    hours,
    times,
    days: fleet.days,
    ops,
    histograms: series
      .flatMap((s) =>
        s.ops.map((o) => ({ project: s.project, op: o.op, hist: o.hist, n: sum(o.hist) })),
      )
      .toSorted((a, b) => b.n - a.n),
    probes,
    outages,
    events,
    marks,
    commits: addDays(series.map((s) => s.commits)),
    checks: {
      passed: addDays(series.map((s) => s.checks.passed)),
      failed: addDays(series.map((s) => s.checks.failed)),
    },
    jobs: {
      ok: addDays(series.map((s) => s.jobs.ok)),
      failed: addDays(series.map((s) => s.jobs.failed)),
      minutes: addDays(series.map((s) => s.jobs.minutes)),
      hosts: mergeRanked(series.map((s) => s.jobs.hosts)),
    },
    agents: {
      n: addDays(series.map((s) => s.agentTasks.n)),
      models: mergeRanked(series.map((s) => s.agentTasks.models)),
    },
    errors,
    usage,
    workers,
    sites,
    web: webTotals(sites),
    edge: edgeTotals(sites),
    rum: rum.toSorted((a, b) => sum(b.loads) - sum(a.loads)),
    visits: rum.length
      ? { loads: addDays(rum.map((r) => r.loads)), visits: addDays(rum.map((r) => r.visits)) }
      : null,
    audience: rum.length
      ? {
          referrers: mergeRanked(rum.map((r) => r.referrers)),
          pages: mergeRanked(
            rum.map((r) =>
              r.pages.map(([p, n]): [string, number] => [rum.length > 1 ? `${r.host}${p}` : p, n]),
            ),
          ),
          countries: mergeRanked(rum.map((r) => r.countries)),
          devices: mergeRanked(rum.map((r) => r.devices)),
          browsers: mergeRanked(rum.map((r) => r.browsers)),
          systems: mergeRanked(rum.map((r) => r.systems)),
        }
      : null,
    spend: !row || row.name === "t3code-custom" ? (fleet.series?.spend ?? []) : [],
    deploys,
    missing,
  };
}

/** The last `range` hours of an hourly column. */
export const slice = <T>(values: ReadonlyArray<T>, range: number) => last(values, range);

export const uptimeCells = (fail: ReadonlyArray<number>, n: ReadonlyArray<number>) =>
  n.map((probes, i) =>
    !probes ? "off" : (fail[i] ?? 0) === 0 ? "ok" : fail[i] === probes ? "err" : "warn",
  ) as Array<"ok" | "warn" | "err" | "off">;

/** Columns cut to the hours since watching began, never under a day, so young history fills its box. */
export function watchedSpan(lists: ReadonlyArray<ReadonlyArray<number>>, range: number): number {
  const first = Math.min(...lists.map((n) => n.findIndex((v) => v > 0)).filter((i) => i >= 0));
  return Number.isFinite(first) ? Math.min(range, Math.max(12, 168 - first)) : range;
}
