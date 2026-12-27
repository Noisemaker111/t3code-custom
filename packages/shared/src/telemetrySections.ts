// What T3's server sends its Telemetry & Analytics page: the files a telemetry loop on the same
// machine keeps in ~/.local/share/fleet-telemetry/out (or T3_TELEMETRY_DIR).
export type Ranked = Array<[label: string, count: number]>;

/** `ms` columns are null for an hour with no samples; counts are zero. */
export interface HourOp {
  op: string;
  source: string;
  n: number[];
  err: number[];
  p50: Array<number | null>;
  p90: Array<number | null>;
  p99: Array<number | null>;
  hist: number[];
}

export interface ProbeSeries {
  target: string;
  kind: string;
  n: number[];
  fail: number[];
  p50: Array<number | null>;
  max: Array<number | null>;
}

export type EventKind = "deploy" | "check" | "job" | "outage" | "error" | "event";

export interface FleetEventRow {
  at: number;
  kind: EventKind;
  bad: boolean;
  text: string;
  ms: number | null;
}

export interface ProjectSeries {
  project: string;
  ops: HourOp[];
  probes: ProbeSeries[];
  events: FleetEventRow[];
  commits: number[];
  checks: { passed: number[]; failed: number[] };
  jobs: { ok: number[]; failed: number[]; minutes: number[]; hosts: Ranked };
  agentTasks: { n: number[]; models: Ranked };
}

export interface WorkerSeries {
  script: string;
  name: string;
  project: string | null;
  deployedAt: string | null;
  observability: boolean;
  logpush: boolean;
  deploys: number[];
  n: number[];
  err: number[];
  p50: Array<number | null>;
  p90: Array<number | null>;
  p99: Array<number | null>;
  dayN: number[];
  dayErr: number[];
  cpuP50: number | null;
  cpuP99: number | null;
  subrequests: number;
}

export interface Edge {
  countries: Ranked;
  paths: Ranked;
  status: Ranked;
  cache: Ranked;
  devices: Ranked;
  browsers: Ranked;
  systems: Ranked;
}

export interface SiteSeries {
  zone: string;
  project: string | null;
  plan: string;
  requests: number[];
  pageViews: number[];
  uniques: number[];
  bytes: number[];
  cachedBytes: number[];
  threats: number[];
  e4: number[];
  e5: number[];
  countries: Ranked;
  hourly: { start: number; requests: number[]; pageViews: number[]; uniques: number[] };
  edge: Edge;
}

export interface RumSeries {
  host: string;
  project: string | null;
  loads: number[];
  visits: number[];
  loadP50: Array<number | null>;
  referrers: Ranked;
  pages: Ranked;
  countries: Ranked;
  devices: Ranked;
  browsers: Ranked;
  systems: Ranked;
  vitals: {
    lcp: number | null;
    inp: number | null;
    cls: number | null;
    fcp: number | null;
    ttfb: number | null;
  } | null;
  speed: { p50: number | null; p90: number | null; p99: number | null } | null;
}

export interface Spend {
  provider: string;
  usd: number[];
  tokens: number[];
}

export interface FleetSeries {
  generatedAt: string | null;
  hourStart: number;
  days: string[];
  bins: number[];
  projects: ProjectSeries[];
  spend: Spend[];
  cloudflare: {
    fetchedAt: string;
    hourStart: number;
    workers: WorkerSeries[];
    sites: SiteSeries[];
    rum: RumSeries[];
  } | null;
  notes: string[];
}

export interface FleetLatencyStats {
  n: number;
  errors: number;
  errorRate: number;
  perHour: number;
  p25: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

export interface FleetReportResponse {
  generatedAt: string | null;
  proberAt: string | null;
  proberCpuSecondsPerHour?: number | null;
  notes: string[];
  projects: Array<{
    project: string;
    repo: string | null;
    inT3: boolean;
    latency: Array<{
      op: string;
      source: string;
      lastAt: string;
      windows: Partial<Record<"1h" | "24h" | "7d", FleetLatencyStats>>;
      row?: boolean;
    }>;
    uptime: {
      up: boolean;
      since: string;
      lastProbeAt: string;
      targets: Array<{ name: string; up: boolean; detail: string; ms?: number | null }>;
      windows: Record<
        "24h" | "7d" | "30d",
        { pct: number; watchedSeconds: number; complete: boolean }
      >;
      outages: Array<{
        target: string;
        start: string;
        end: string | null;
        seconds: number;
        reason: string;
      }>;
      foundDown: Array<{ target: string; since: string; until: string | null; reason: string }>;
    } | null;
    retired: Array<{ address: string; why: string }>;
    deploy: { at: string; version: string; how: string } | null;
    usage: Array<{ label: string; count: number }>;
    errors: Array<{ label: string; count: number }>;
    spend: Array<{ feature: string; usd: number; window: string }>;
    reasons: Partial<Record<"latency" | "uptime" | "deploy", string>>;
  }>;
}

/** An open problem, and how often it was seen. */
export interface Alert {
  from: string;
  text: string;
  count: number;
}

/** The list and the all-projects view. */
export interface FleetSection {
  report: FleetReportResponse;
  series: FleetSeries;
  alerts: Alert[];
}

/** Everything about one project. */
export interface ProjectSection {
  report: FleetReportResponse["projects"][number];
  series: ProjectSeries | null;
  workers: WorkerSeries[];
  sites: SiteSeries[];
  rum: RumSeries[];
}
