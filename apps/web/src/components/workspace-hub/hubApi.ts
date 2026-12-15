// Shared typed API client, formatters (Detroit 12h), and pure SVG charts for T3 Workspace Hub tabs

export const DEFAULT_HUB_API_URL = "http://127.0.0.1:3775";

export function getHubApiBase(): string {
  try {
    const saved = localStorage.getItem("t3code:hub-api-url");
    if (saved && saved.trim()) return saved.trim().replace(/\/+$/, "");
  } catch {
    // ignore
  }
  return DEFAULT_HUB_API_URL;
}

export async function hubGet<T>(path: string): Promise<T> {
  const res = await fetch(`${getHubApiBase()}${path}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
  return res.json() as Promise<T>;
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
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
  }>;
}

export interface QuotasResponse {
  ok: boolean;
  data?: {
    pools?: Array<{
      id: string;
      name: string;
      state: string;
      usedPct: number | null;
      resetsAt: number | null;
      tokens1h?: number;
      requests1h?: number;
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

export interface WhiteboardDoc {
  id: string;
  title: string;
  updatedAt: string;
  viewport: { x: number; y: number; zoom: number };
  nodes: Array<{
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
  edges: Array<{ id: string; from: string; to: string; label?: string }>;
  strokes: Array<{ id: string; color: string; width: number; points: Array<[number, number]> }>;
}
