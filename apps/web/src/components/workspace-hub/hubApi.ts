// Shared typed API client, formatters (Detroit 12h), and pure SVG charts for T3 Workspace Hub tabs

const DEFAULT_HUB_API_URL = "http://127.0.0.1:3775";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The server route in jonHubProxy.ts. */
const HUB_PROXY_PATH = "/api/hub";

/**
 * The hub runs on the machine that runs T3. A browser on that machine asks it directly; a phone or
 * any other browser asks the T3 server it loaded from, which passes the read on.
 */
export function getHubApiBase(): string {
  try {
    const saved = localStorage.getItem("t3code:hub-api-url");
    if (saved && saved.trim()) return saved.trim().replace(/\/+$/, "");
  } catch {
    // ignore
  }
  return isHubProxied() ? `${window.location.origin}${HUB_PROXY_PATH}` : DEFAULT_HUB_API_URL;
}

function isHubProxied(): boolean {
  if (typeof window === "undefined" || window.desktopBridge) return false;
  const { protocol, hostname } = window.location;
  return protocol.startsWith("http") && !LOOPBACK.has(hostname);
}

/** The T3 server authenticates a proxied read with the session this page already has. */
export const hubRequestInit = (): RequestInit => (isHubProxied() ? { credentials: "include" } : {});

const memCache = new Map<string, { value: unknown; at: number }>();
const inFlightReq = new Map<string, Promise<unknown>>();
const LS_PREFIX = "t3hub:v2:";

function lsGet<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v: T; at: number };
    return parsed?.v ?? null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: unknown): void {
  try {
    const str = JSON.stringify({ v: value, at: Date.now() });
    if (str.length < 450_000) {
      localStorage.setItem(LS_PREFIX + key, str);
    }
  } catch {
    // ignore quota errors
  }
}

function hubSeedCache(path: string, value: unknown): void {
  if (value == null) return;
  memCache.set(path, { value, at: Date.now() });
  lsSet(path, value);
}

export function hubPeek<T>(path: string): T | null {
  const m = memCache.get(path);
  if (m) return m.value as T;
  const ls = lsGet<T>(path);
  if (ls !== null) {
    memCache.set(path, { value: ls, at: 0 });
  }
  return ls;
}

export async function hubGet<T>(
  path: string,
  opts?: { force?: boolean; revalidate?: boolean },
): Promise<T> {
  const force = Boolean(opts?.force);
  if (!force) {
    const pending = inFlightReq.get(path) as Promise<T> | undefined;
    if (pending) return pending;
  }
  const url = `${getHubApiBase()}${path}`;
  const req = fetch(url, {
    cache: opts?.revalidate ? "no-cache" : "no-store",
    ...hubRequestInit(),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
      const data = (await res.json()) as T;
      hubSeedCache(path, data);
      return data;
    })
    .finally(() => {
      inFlightReq.delete(path);
    });
  inFlightReq.set(path, req);
  return req;
}

let bootstrapPromise: Promise<void> | null = null;
export function prefetchHubBootstrap(force = false): Promise<void> {
  if (bootstrapPromise && !force) return bootstrapPromise;
  bootstrapPromise = fetch(`${getHubApiBase()}/api/bootstrap${force ? "?refresh=1" : ""}`, {
    cache: "no-store",
    ...hubRequestInit(),
  })
    .then(async (res) => {
      if (!res.ok) return;
      const b = (await res.json()) as HubBootstrapResponse;
      if (b.sites7d) hubSeedCache("/api/telemetry/sites?days=7", b.sites7d);
      if (b.workers) hubSeedCache("/api/telemetry/workers", b.workers);
      if (b.spend) hubSeedCache("/api/telemetry/spend", b.spend);
      if (b.fleet) hubSeedCache("/api/telemetry/fleet", b.fleet);
      if (b.databuddy) hubSeedCache("/api/analytics/databuddy?days=7", b.databuddy);
      if (b.projectsAudit) hubSeedCache("/api/projects/audit", b.projectsAudit);
      if (b.quotas) hubSeedCache("/api/tokens/quotas", b.quotas);
      if (b.history) hubSeedCache("/api/tokens/history", b.history);
      if (b.insights3d) hubSeedCache("/api/tokens/insights?days=3", b.insights3d);
    })
    .catch(() => {})
    .finally(() => {
      bootstrapPromise = null;
    });
  return bootstrapPromise;
}

export async function hubPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${getHubApiBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
  return res.json() as Promise<T>;
}

export async function hubPut<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${getHubApiBase()}${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
  return res.json() as Promise<T>;
}

export const SERIES_COLORS = [
  "#2563eb",
  "#d9480f",
  "#0d9488",
  "#d97706",
  "#dc2626",
  "#0284c7",
  "#15803d",
  "#be123c",
  "#475569",
  "#0f766e",
] as const;

export function fmtCompact(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

export function fmtBytes(bytes: number | null | undefined): string {
  const b = Number(bytes) || 0;
  if (b >= 1e12) return `${(b / 1e12).toFixed(2)} TB`;
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(0)} KB`;
  return `${Math.round(b)} B`;
}

export function fmtMs(ms: number | null | undefined): string {
  const v = Number(ms) || 0;
  if (v >= 3600_000) return `${(v / 3600_000).toFixed(1)}h`;
  if (v >= 60_000) return `${(v / 60_000).toFixed(1)}m`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}s`;
  return `${Math.round(v)}ms`;
}

export function fmtDetroit(iso: string | number | null | undefined, includeDate = true): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      ...(includeDate ? { month: "short", day: "numeric" } : {}),
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(d);
  } catch {
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  }
}

export interface SiteDayPoint {
  date: string;
  requests: number;
  pageViews: number;
  uniques: number;
  bytes: number;
  cachedBytes: number;
  threats: number;
  status4xx: number;
  status5xx: number;
}

export interface CloudflareSiteSummary {
  zoneId: string;
  domain: string;
  status: string;
  plan: string;
  requests: number;
  pageViews: number;
  uniques: number;
  bytes: number;
  cacheRatio: number;
  threats: number;
  status4xx: number;
  status5xx: number;
  errorRatePct: number;
  daily: SiteDayPoint[];
  databuddyWebsiteId?: string | null;
}

export interface CloudflareSitesResponse {
  ok: boolean;
  error?: string;
  fetchedAt: string;
  windowDays: number;
  sites: CloudflareSiteSummary[];
  totals: {
    requests: number;
    pageViews: number;
    uniques: number;
    bytes: number;
    threats: number;
    status4xx: number;
    status5xx: number;
  };
  dailyCombined: SiteDayPoint[];
}

export interface SiteProbeResult {
  domain: string;
  url: string;
  ok: boolean;
  status: number | null;
  ttfbMs: number;
  checkedAt: string;
  error?: string;
}

export interface DatabuddySummary {
  configured: boolean;
  apiBaseUrl: string;
  sites: Array<{ id: string; domain: string; label: string; source: string }>;
  metrics: Array<{
    websiteId: string;
    domain: string;
    label: string;
    ok: boolean;
    error?: string;
    visitors?: number;
    pageviews?: number;
    sessions?: number;
    bounceRate?: number;
  }>;
}

export type ThoughtCategory =
  | "stuck_or_confusion"
  | "doc_or_rule_drift"
  | "retry_or_workaround"
  | "tooling_or_env_friction"
  | "verification_and_proof"
  | "architecture_and_planning"
  | "routine";

export interface TurnItemRecord {
  id: string;
  threadId: string;
  threadTitle: string;
  projectId: string | null;
  projectTitle: string;
  type: string;
  status: string;
  title: string | null;
  toolName: string | null;
  text: string | null;
  input: string | null;
  output: string | null;
  exitCode: number | null;
  fileName: string | null;
  failureMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  durationMs: number;
  thoughtCategories: ThoughtCategory[];
  outlierFlags: string[];
}

export interface InsightsReport {
  generatedAt: string;
  windowDays: number;
  threadsScanned: number;
  itemsScanned: number;
  totals: {
    thoughts: number;
    commands: number;
    toolCalls: number;
    fileChanges: number;
    errors: number;
    compactions: number;
    interrupts: number;
    totalDurationMs: number;
    waitSmellMs: number;
    failedCommands: number;
  };
  thoughtBreakdown: Record<ThoughtCategory, { count: number; pct: number; totalMs: number }>;
  timeline: Array<{
    bucket: string;
    commands: number;
    failedCommands: number;
    failRatePct: number;
    thoughts: number;
    frictionThoughts: number;
    toolCalls: number;
    durationMs: number;
  }>;
  toolStats: Array<{
    name: string;
    kind: string;
    count: number;
    failedCount: number;
    totalMs: number;
    medianMs: number;
    p95Ms: number;
    maxMs: number;
  }>;
  repeatedLoops: Array<{
    command: string;
    count: number;
    threadId: string;
    threadTitle: string;
    projectTitle: string;
    totalMs: number;
  }>;
  phraseOutliers: Array<{
    phrase: string;
    count: number;
    threadCount: number;
    category: ThoughtCategory;
    score: number;
    sampleThought: string;
    sampleThreadId: string;
    sampleThreadTitle: string;
  }>;
  leads: Array<{
    id: string;
    severity: "high" | "medium" | "low";
    area: string;
    title: string;
    evidence: string;
    wastedMinutes: number;
    occurrences: number;
    sampleThreadIds: string[];
  }>;
  recentItems: TurnItemRecord[];
  assemblyLine?: AssemblyLineStage[];
  hotspots3d?: HotspotNode3D[];
  projectBudgets?: ProjectUsageBudget[];
  modelReliability?: ModelReliabilityRow[];
  retryWasteMs?: number;
  retryWastePct?: number;
}

export type AssemblyStageId =
  | "context_read"
  | "reasoning"
  | "doc_drift"
  | "edit_patch"
  | "build_shell"
  | "wait_poll"
  | "retry_fail";

export interface AssemblyLineStage {
  id: AssemblyStageId;
  label: string;
  count: number;
  totalMs: number;
  sharePct: number;
  p50Ms: number;
  p95Ms: number;
  failCount: number;
  failPct: number;
  wastedMs: number;
  topTool: string | null;
  topProject: string | null;
  severity: "ok" | "warn" | "hot";
}

export interface HotspotNode3D {
  id: string;
  stage: AssemblyStageId;
  stageIndex: number;
  stageLabel: string;
  project: string;
  label: string;
  detail: string;
  x: number;
  y: number;
  z: number;
  radius: number;
  calls: number;
  failPct: number;
  loops: number;
  p95Ms: number;
  totalMs: number;
  wastedMs: number;
  sampleThreadId: string | null;
  sampleThreadTitle: string | null;
  severity: "ok" | "warn" | "hot";
}

export interface ProjectUsageBudget {
  projectId: string | null;
  projectTitle: string;
  threads: number;
  items: number;
  totalMs: number;
  wastedMs: number;
  failPct: number;
  loops: number;
  sharePct: number;
  status: "ok" | "watch" | "hot";
}

export interface ModelReliabilityRow {
  model: string;
  provider: string;
  threads: number;
  commands: number;
  attemptFailPct: number;
  finalFailPct: number;
  totalTokens: number;
  outputTokens: number;
  costUsd: number;
  costPerThread: number;
}

export interface ProjectSourceAudit {
  rank: number;
  projectId: string | null;
  title: string;
  slug: string;
  workspaceRoot: string | null;
  kind: "web" | "worker" | "game" | "infra" | "desktop" | "ai";
  framework: string;
  recentThreads: number;
  activeThreads: number;
  lastActiveAt: string | null;
  domains: string[];
  workerNames: string[];
  cloudflare: {
    connected: boolean;
    requests7d: number;
    pageViews7d: number;
    uniques7d: number;
    bytes7d: number;
    cacheRatio: number;
    errorRatePct: number;
    workerInvocations7d: number;
    workerErrors7d: number;
  };
  analytics: {
    provider: "databuddy" | "cloudflare" | "posthog" | "ga" | "none";
    connected: boolean;
    databuddyWebsiteId: string | null;
    detectedFeatures: string[];
    missingFeatures: string[];
    evidence: string[];
  };
  logging: {
    level: "structured" | "basic" | "none";
    cloudflareObservability: boolean;
    nonBlocking: boolean;
    detectedTools: string[];
    missingFeatures: string[];
    evidence: string[];
    safetyNote: string;
  };
}

export interface ProjectsAuditResponse {
  generatedAt: string;
  projects: ProjectSourceAudit[];
  summary: {
    totalProjects: number;
    analyticsConnected: number;
    databuddyConnected: number;
    cloudflareConnected: number;
    structuredLoggingCount: number;
  };
}

export interface CloudflareWorkerStat {
  scriptName: string;
  projectTitle: string | null;
  modifiedOn: string | null;
  logpush: boolean;
  observabilityEnabled: boolean;
  requests7d: number;
  errors7d: number;
  errorRatePct: number;
  subrequests7d: number;
  cpuP50Ms: number;
  cpuP99Ms: number;
}

export interface CloudflareWorkersResponse {
  ok: boolean;
  error?: string;
  fetchedAt: string;
  accountId: string | null;
  workers: CloudflareWorkerStat[];
  totals: {
    workers: number;
    requests7d: number;
    errors7d: number;
    subrequests7d: number;
  };
}

export interface HubBootstrapResponse {
  generatedAt: string;
  cachedMs: number;
  sites7d?: CloudflareSitesResponse;
  workers?: CloudflareWorkersResponse;
  spend?: SpendResponse;
  fleet?: FleetResponse;
  databuddy?: DatabuddySummary;
  projectsAudit?: ProjectsAuditResponse;
  quotas?: QuotasResponse;
  history?: TokenHistoryResponse;
  insights3d?: InsightsReport;
}

export interface TokenHistoryResponse {
  readAt: string | null;
  byDay: Array<{
    day: string;
    totalTokens: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
  }>;
  byModel: Array<{
    provider: string;
    model: string;
    totalTokens: number;
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
  }>;
}

export interface QuotasResponse {
  ok: boolean;
  error?: string;
  data?: {
    pools?: Array<{
      id: string;
      name: string;
      state: string;
      binding?: string;
      usedPct: number | null;
      resetsAt: number | null;
      tokens1h?: number;
      requests1h?: number;
    }>;
  };
}

export interface BudgetLedgerEntry {
  id: string;
  group: "google" | "ai-plans" | "api-credits" | "compute" | "github" | "cloudflare" | "other";
  name: string;
  kind: string;
  unit: string;
  remaining: number | null;
  total: number | null;
  used: number | null;
  usedPct: number | null;
  cashChargedUsd?: number | null;
  cadence: "resets" | "expires" | "never-refills" | "fixed" | "unknown";
  cadenceAt: string | null;
  cadenceLabel: string;
  atZero: "stops" | "slows" | "charges-real-money" | "unknown";
  burnPerDay: number | null;
  runOutAt: string | null;
  runOutLabel: string;
  comingChanges?: Array<{ label: string; usdPerDay: number; runOutLabel: string }>;
  source: string;
  readAt: string | null;
  ageSec: number | null;
  stale: boolean;
  unknownWhy: string | null;
  threeGuards: {
    officialNumber: boolean;
    earlyWarning: boolean;
    hardStop: boolean;
    gaps: string[];
  };
  note?: string;
  inUse: boolean;
}

export interface BudgetLedgerResponse {
  available: boolean;
  generatedAt?: string;
  detroitTime?: string;
  entries?: BudgetLedgerEntry[];
  missingOrBroken?: string[];
  selfCost?: {
    cpuMs: number;
    wallMs: number;
    diskBytesWritten: number;
    apiCalls: number;
    usd: number;
    withinBudget: boolean;
  };
  error?: string;
}

export interface GcpCreditsQuotaResponse {
  version: 1;
  accounts: Array<{
    id: string;
    label: string;
    windows: Array<{
      id: string;
      kind: "session" | "weekly" | "monthly" | "other";
      label: string;
      usedPercent: number;
    }>;
  }>;
}

export interface EttinLaneInfo {
  availablePermits?: number;
  capacity?: number;
  mode?: string;
  routes?: string[];
}

export interface EttinStatusResponse {
  fetchedAt: string;
  health: {
    ok: boolean;
    url: string;
    error?: string;
    model?: string;
    modelVersion?: string;
    modelStage?: string;
    precision?: string;
    schemaVersion?: string;
    taskSizerVersion?: string;
    uptimeSec?: number;
    catalogVectors?: number;
    memoryDescriptions?: number;
    telemetryDropped?: number;
    telemetryPending?: number;
    cacheSize?: number;
    intraThreads?: number;
    rssMb?: number;
    heads: {
      routeLoaded: boolean;
      taskSizerLoaded: boolean;
      rerankerLoaded: boolean;
      sideLaneLoaded: boolean;
      unifiedProfilerLoaded: boolean;
    };
    lanes: Record<string, EttinLaneInfo>;
  };
  dashboard: {
    available: boolean;
    path: string;
    sizeBytes: number;
    updatedAt: string | null;
  };
  routing: {
    available: boolean;
    taggedTotal: number;
    tagged24h: number;
    driftCounts: Array<{ kind: string; count: number }>;
    complexityCounts: Array<{ level: string; count: number }>;
    recentRoutes: Array<{
      decision_id: string;
      ts: string;
      project: string | null;
      model_version: string | null;
      task_complexity: string | null;
      chosen_provider: string | null;
      chosen_model: string | null;
      chosen_effort: string | null;
      outcome: string | null;
      prompt_preview: string | null;
    }>;
  };
}

export interface SpendResponse {
  ok: boolean;
  data?: {
    anomalies?: Array<{
      key: string;
      service: string;
      severity: string;
      message: string;
      value?: number;
    }>;
  };
}

export interface FleetResponse {
  issues?: {
    ok: boolean;
    data?: Array<{
      id?: string;
      repo?: string;
      kind?: string;
      how?: string;
      where?: string;
      why?: string;
      fp?: string;
      count?: number;
    }>;
  };
}

// GET /api/telemetry/fleet-report (built by tokens-and-context tools/telemetry/report.ts).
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

export interface WhiteboardDoc {
  id: string;
  title: string;
  updatedAt: string;
  tldrawSnapshot?: unknown;
  textSummary?: string[];
  shapeCount?: number;
  viewport?: { x: number; y: number; zoom: number };
  nodes?: Array<{
    id: string;
    kind: "sticky" | "box" | "text" | "project" | "thread";
    x: number;
    y: number;
    w: number;
    h: number;
    title: string;
    body: string;
    tone: "neutral" | "accent" | "success" | "warning" | "error";
    refId?: string;
    refUrl?: string;
  }>;
  edges?: Array<{ id: string; from: string; to: string; label?: string }>;
  strokes?: Array<{ id: string; color: string; width: number; points: Array<[number, number]> }>;
}
