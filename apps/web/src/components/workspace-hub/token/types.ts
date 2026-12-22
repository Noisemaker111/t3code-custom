// The Token Control section (customize wall-pages.ts).
import type { BudgetLedgerEntry, EttinStatusResponse, InsightsReport } from "../hubApi";

export interface Pool {
  id: string;
  name: string;
  state: string;
  binding?: string;
  usedPct: number | null;
  resetsAt: number | null;
  windows?: Array<{ name: string; usedPct: number | null; resetsAt: number | null }>;
  burnPctPerH: number | null;
  burnFrom?: string;
  projectedPct: number | null;
  sparePct: number | null;
  runsOutAt: number | null;
  tokens1h?: number;
  requests1h?: number;
  source?: string;
  note?: string;
  /** Set when the reading is old: it was recorded by hand or its source stopped answering. */
  readAt: number | null;
}

export type BudgetEntry = Omit<BudgetLedgerEntry, "ageSec"> & {
  burnRange?: { low: number; high: number } | null;
  baselinePerDay?: number | null;
  grants?: Array<{
    name: string;
    originalUsd: number;
    remainingUsd: number;
    start: string;
    end: string;
    expired: boolean;
  }>;
};

export interface DayRow {
  day: string;
  totalTokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export interface ModelRow {
  provider: string;
  model: string;
  totalTokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export type Run = {
  id: string;
  threadId: string;
  threadTitle: string;
  projectTitle: string;
  type: string;
  status: string;
  toolName: string | null;
  exitCode: number | null;
  durationMs: number;
  startedAt: string | null;
  outlierFlags: string[];
  input: string | null;
};

export type Insights = Pick<
  InsightsReport,
  | "windowDays"
  | "threadsScanned"
  | "itemsScanned"
  | "totals"
  | "thoughtBreakdown"
  | "timeline"
  | "toolStats"
  | "repeatedLoops"
  | "phraseOutliers"
  | "leads"
> & {
  retryWasteMs: number;
  retryWastePct: number;
  slowestItems: Run[];
  waitSmells: Run[];
  recentItems: Run[];
  failureFamilies: Array<{
    family: string;
    count: number;
    threads: number;
    sampleCommand: string;
    sampleExitCode: number | null;
    totalMs: number;
    threadId?: string;
  }>;
  assemblyLine: NonNullable<InsightsReport["assemblyLine"]>;
  hotspots: Array<
    Omit<NonNullable<InsightsReport["hotspots3d"]>[number], "x" | "y" | "z" | "radius">
  >;
  projectBudgets: NonNullable<InsightsReport["projectBudgets"]>;
  modelReliability: NonNullable<InsightsReport["modelReliability"]>;
};

export interface Tier {
  account: string;
  displayName: string;
  job: string;
  tier: string;
  model: string;
  provider: string;
  slug: string;
  source: string;
  limitStatus: string;
  observedAt: string | null;
  remainingPct: number | null;
  usedPct: number | null;
  resetsAt: string | number | null;
  creditsRemainingUsd: number | null;
  todayTurns: number;
  todaySharePct: number;
  benchmark?: {
    cost?: number;
    effort?: string;
    engineering?: number;
    intelligence?: number;
    ops?: number;
    measuredAt?: string;
  } | null;
}

export interface EttinSection {
  health: Omit<EttinStatusResponse["health"], "uptimeSec"> & { startedAt: number | null };
  dashboard: EttinStatusResponse["dashboard"] | null;
  routing:
    | (Omit<EttinStatusResponse["routing"], "recentRoutes"> & {
        recentRoutes: Array<
          EttinStatusResponse["routing"]["recentRoutes"][number] & {
            stream?: string | null;
            wall_ms?: number | null;
            output_tok?: number | null;
            why?: string[] | null;
          }
        >;
      })
    | null;
  tiers: { available: boolean; todayTotalTurns: number; tiers: Tier[] };
}

export interface RateWindow {
  window: string;
  samples: number;
  confidence: string;
  maxObservedUsedPct: number | null;
  resetCadenceHours: number | null;
  inferred100PctPromptTokens: number | null;
  inferred100PctOutputTokens: number | null;
  inferred100PctRequests: number | null;
  per1PctPromptTokens: number | null;
}

export interface RatePool {
  pool: string;
  models: string[];
  windows: Record<string, RateWindow>;
  burst: {
    requests: number;
    rateLimitHits: number;
    rateLimitPct: number;
    maxSafeRpm: number | null;
    maxSafeTotalTpm: number | null;
    maxSafeConcurrency: number | null;
    recommendedSafeConcurrency: number | null;
    recommendedSafeRpm: number | null;
  };
  notes: string[];
}

export interface RateModel {
  model: string;
  pool: string;
  turns: number;
  totalPromptTokens: number;
  uncachedTokens: number;
  outputTokens: number;
  cacheHitPct: number;
  medianPromptPerTurn: number;
  rateLimitHits: number;
}

export interface TokenSection {
  quotas: { ok: boolean; error: string | null; pools: Pool[] };
  credits: Array<{
    id: string;
    label: string;
    windows: Array<{ id: string; label: string; usedPercent: number }>;
  }>;
  budget: {
    available: boolean;
    error?: string;
    generatedAt?: string;
    entries: BudgetEntry[];
    missingOrBroken?: string[];
    selfCost?: { cpuMs: number; wallMs: number; apiCalls: number; usd: number };
  };
  history: {
    byDay: DayRow[];
    byModel: ModelRow[];
    providers: Array<{ day: string; provider: string; totalTokens: number; costUsd: number }>;
  };
  insights: Insights | null;
  ettin: EttinSection | null;
  rates: {
    ok: boolean;
    error: string | null;
    days: number | null;
    sources: Record<string, number>;
    pools: Record<string, RatePool>;
    models: RateModel[];
  };
}
