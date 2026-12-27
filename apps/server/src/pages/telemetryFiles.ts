// oxlint-disable effecttsgo/node-builtin-import -- reads files another program on this machine writes.
// The telemetry loop's files as page sections. One section holds what the project list and the
// all-projects view draw, and each project's full detail is its own.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DashboardWeb } from "@t3tools/shared/pageSections";
import type {
  Alert,
  FleetReportResponse,
  FleetSection,
  FleetSeries,
  ProjectSection,
} from "@t3tools/shared/telemetrySections";

/** The page draws the newest events plus recent failures. */
const EVENTS = 60;
const TOP_OPERATIONS = 24;
const none = { p50: [], p90: [], p99: [] };
const sum = (list: ReadonlyArray<number>) => list.reduce((a, b) => a + b, 0);
const newest = <T extends { readonly at: number }>(events: ReadonlyArray<T>) =>
  events.toSorted((a, b) => b.at - a.at).slice(0, EVENTS);
const top = <T extends { readonly count: number }>(rows: ReadonlyArray<T>, limit: number) =>
  rows.toSorted((a, b) => b.count - a.count).slice(0, limit);

type Latency = FleetReportResponse["projects"][number]["latency"];
const mainOf = (latency: Latency) =>
  latency.find((o) => o.windows["24h"]) ?? latency.find((o) => o.windows["7d"]);

function fleetSection(
  report: FleetReportResponse,
  series: FleetSeries,
  alerts: Alert[],
): FleetSection {
  const busiest = new Set(
    report.projects
      .flatMap((p) => p.latency.map((o) => ({ o, n: o.windows["7d"]?.n ?? 0 })))
      .toSorted((a, b) => b.n - a.n)
      .slice(0, TOP_OPERATIONS)
      .map((x) => x.o),
  );
  const widest = series.projects
    .flatMap((p) => p.ops.map((o) => ({ o, n: sum(o.hist) })))
    .toSorted((a, b) => b.n - a.n)[0]?.o;
  const recent = new Set(newest(series.projects.flatMap((p) => p.events)));
  const { cloudflare } = series;
  return {
    alerts,
    report: {
      ...report,
      projects: report.projects.map((p) => {
        const main = mainOf(p.latency);
        return {
          ...p,
          latency: p.latency
            .filter((o) => o === main || busiest.has(o))
            .map(({ windows: { "1h": _hour, ...windows }, ...o }) => ({ ...o, windows })),
          usage: top(p.usage, 6),
          errors: top(p.errors, 4),
          spend: [],
        };
      }),
    },
    series: {
      ...series,
      projects: series.projects.map((p) => {
        const main = mainOf(report.projects.find((r) => r.project === p.project)?.latency ?? []);
        return {
          ...p,
          // Across projects only counts add, so percentiles stay with the project's own section.
          ops: p.ops
            .filter((o) => o === widest || (o.op === main?.op && o.source === main.source))
            .map((o) => ({ ...o, ...none, hist: o === widest ? o.hist : [] })),
          events: p.events.filter((e) => recent.has(e)),
        };
      }),
      cloudflare: cloudflare && {
        ...cloudflare,
        workers: cloudflare.workers.map((w) => ({ ...w, ...none })),
      },
    },
  };
}

function projectSection(
  report: FleetReportResponse,
  series: FleetSeries,
  name: string,
): ProjectSection | null {
  const entry = report.projects.find((p) => p.project === name);
  if (!entry) return null;
  const mine = <T extends { readonly project: string | null }>(list: ReadonlyArray<T> = []) =>
    list.filter((x) => x.project === name);
  const own = mine(series.projects)[0];
  return {
    report: entry,
    series: own ? { ...own, events: newest(own.events) } : null,
    workers: mine(series.cloudflare?.workers),
    sites: mine(series.cloudflare?.sites),
    rum: mine(series.cloudflare?.rum),
  };
}

/** Cloudflare's last week for the dashboard, or null when nothing here collects it. */
function webSection(series: FleetSeries): DashboardWeb | null {
  const { cloudflare } = series;
  if (!cloudflare) return null;
  const week = (values: ReadonlyArray<number>) => sum(values.slice(-7));
  const total = (key: "requests" | "pageViews" | "uniques", at: number) =>
    sum(cloudflare.sites.map((s) => s[key][at] ?? 0));
  return {
    readAt: cloudflare.fetchedAt,
    sites: cloudflare.sites.map((s) => ({
      domain: s.zone,
      project: s.project,
      requests: week(s.requests),
      pageViews: week(s.pageViews),
      uniques: week(s.uniques),
      bytes: week(s.bytes),
      cachedBytes: week(s.cachedBytes),
      threats: week(s.threats),
      status4xx: week(s.e4),
      status5xx: week(s.e5),
      dailyRequests: s.requests.slice(-7),
    })),
    days: series.days
      .map((date, at) => ({
        date,
        requests: total("requests", at),
        pageViews: total("pageViews", at),
        uniques: total("uniques", at),
      }))
      .slice(-7),
    workers: cloudflare.workers.map((w) => ({
      name: w.name,
      project: w.project,
      requests: sum(w.n),
      errors: sum(w.err),
      cpuP50Ms: w.cpuP50,
      cpuP99Ms: w.cpuP99,
    })),
  };
}

const NO_REPORT: FleetReportResponse = {
  generatedAt: null,
  proberAt: null,
  notes: [],
  projects: [],
};
const NO_SERIES: FleetSeries = {
  generatedAt: null,
  hourStart: 0,
  days: [],
  bins: [],
  projects: [],
  spend: [],
  cloudflare: null,
  notes: ["Nothing collects telemetry on T3's server yet."],
};

const files = new Map<string, { readonly stamp: string; readonly value: unknown }>();

/** A file is read again only once it has changed. */
function read<T>(name: string, empty: T): T {
  const folder =
    process.env["T3_TELEMETRY_DIR"] ??
    NodePath.join(NodeOS.homedir(), ".local/share/fleet-telemetry/out");
  const path = NodePath.join(folder, name);
  const stat = NodeFS.statSync(path, { throwIfNoEntry: false });
  if (!stat) return empty;
  const stamp = `${stat.mtimeMs}-${stat.size}`;
  const known = files.get(path);
  if (known?.stamp === stamp) return known.value as T;
  const value = JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  files.set(path, { stamp, value });
  return value;
}

export const readWeb = () => webSection(read("series.json", NO_SERIES));

/** The whole fleet, one project, or null for a project nobody reports on. */
export function readTelemetry(project: string | null): FleetSection | ProjectSection | null {
  const report = read("report.json", NO_REPORT);
  const series = read("series.json", NO_SERIES);
  return project === null
    ? fleetSection(report, series, read<Alert[]>("alerts.json", []))
    : projectSection(report, series, project);
}
