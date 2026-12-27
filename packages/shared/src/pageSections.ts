// What T3's server sends its Dashboard, Token Control and whiteboard pages, read on both sides.

export type ThoughtCategory =
  | "stuck_or_confusion"
  | "doc_or_rule_drift"
  | "retry_or_workaround"
  | "tooling_or_env_friction"
  | "verification_and_proof"
  | "architecture_and_planning"
  | "routine";

export type WorkStageId =
  | "context_read"
  | "reasoning"
  | "doc_drift"
  | "edit_patch"
  | "build_shell"
  | "wait_poll"
  | "retry_fail";

export interface ToolTiming {
  readonly name: string;
  readonly kind: "command" | "tool" | "reasoning" | "file_change";
  readonly count: number;
  readonly failedCount: number;
  readonly totalMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface FailureFamily {
  readonly family: string;
  readonly count: number;
  readonly threads: number;
  readonly sampleCommand: string;
  readonly sampleExitCode: number | null;
  readonly totalMs: number;
  readonly threadId: string;
}

export interface RepeatedCommand {
  readonly command: string;
  readonly count: number;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly totalMs: number;
}

export interface PhraseOutlier {
  readonly phrase: string;
  readonly count: number;
  readonly threadCount: number;
  readonly category: ThoughtCategory;
  readonly score: number;
  readonly sampleThought: string;
  readonly sampleThreadId: string;
  readonly sampleThreadTitle: string;
}

export interface WorkLead {
  readonly id: string;
  readonly severity: "high" | "medium" | "low";
  readonly area: "docs" | "agents" | "tooling" | "commands" | "context";
  readonly title: string;
  readonly evidence: string;
  readonly wastedMinutes: number;
  readonly occurrences: number;
  readonly sampleThreadIds: ReadonlyArray<string>;
}

export interface WorkHour {
  readonly bucket: string;
  readonly commands: number;
  readonly failedCommands: number;
  readonly thoughts: number;
  readonly frictionThoughts: number;
  readonly toolCalls: number;
}

export interface WorkStage {
  readonly id: WorkStageId;
  readonly label: string;
  readonly count: number;
  readonly totalMs: number;
  readonly sharePct: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly failCount: number;
  readonly failPct: number;
  readonly wastedMs: number;
  readonly topTool: string | null;
  readonly topProject: string | null;
  readonly severity: "ok" | "warn" | "hot";
}

export interface Hotspot {
  readonly id: string;
  readonly stage: WorkStageId;
  readonly stageLabel: string;
  readonly project: string;
  readonly label: string;
  readonly detail: string;
  readonly calls: number;
  readonly failPct: number;
  readonly loops: number;
  readonly p95Ms: number;
  readonly totalMs: number;
  readonly wastedMs: number;
  readonly sampleThreadId: string | null;
  readonly severity: "ok" | "warn" | "hot";
}

export interface ProjectWork {
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly threads: number;
  readonly items: number;
  readonly totalMs: number;
  readonly wastedMs: number;
  readonly failPct: number;
  readonly loops: number;
  readonly sharePct: number;
  readonly status: "ok" | "watch" | "hot";
}

export interface ModelWork {
  readonly model: string;
  readonly provider: string;
  readonly threads: number;
  readonly commands: number;
  readonly attemptFailPct: number;
  readonly finalFailPct: number;
  readonly totalTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly costPerThread: number;
}

/** One step an agent took, short enough for a table. */
export interface WorkRun {
  readonly id: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly type: string;
  readonly status: string;
  readonly toolName: string | null;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly startedAt: string | null;
  readonly outlierFlags: ReadonlyArray<string>;
  readonly input: string | null;
}

export interface WorkTotals {
  readonly thoughts: number;
  readonly commands: number;
  readonly toolCalls: number;
  readonly fileChanges: number;
  readonly errors: number;
  readonly compactions: number;
  readonly interrupts: number;
  readonly totalDurationMs: number;
  readonly waitSmellMs: number;
  readonly failedCommands: number;
}

/** What agents did with their time in the newest threads of a window, from T3's own store. */
export interface WorkReport {
  readonly windowDays: number;
  readonly threadsScanned: number;
  readonly itemsScanned: number;
  readonly totals: WorkTotals;
  readonly thoughtBreakdown: Record<
    ThoughtCategory,
    { readonly count: number; readonly pct: number; readonly totalMs: number }
  >;
  readonly timeline: ReadonlyArray<WorkHour>;
  readonly toolStats: ReadonlyArray<ToolTiming>;
  readonly slowestItems: ReadonlyArray<WorkRun>;
  readonly waitSmells: ReadonlyArray<WorkRun>;
  readonly repeatedLoops: ReadonlyArray<RepeatedCommand>;
  readonly failureFamilies: ReadonlyArray<FailureFamily>;
  readonly phraseOutliers: ReadonlyArray<PhraseOutlier>;
  readonly leads: ReadonlyArray<WorkLead>;
  readonly recentItems: ReadonlyArray<WorkRun>;
  readonly stages: ReadonlyArray<WorkStage>;
  readonly hotspots: ReadonlyArray<Hotspot>;
  readonly projects: ReadonlyArray<ProjectWork>;
  readonly models: ReadonlyArray<ModelWork>;
  readonly retryWasteMs: number;
  readonly retryWastePct: number;
}

/** One plan's allowance, as the provider last reported it. */
export interface PlanLimit {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly windows: ReadonlyArray<{
    readonly name: string;
    readonly usedPct: number;
    readonly resetsAt: number | null;
  }>;
  /** The fullest window, which is the one that stops work first. */
  readonly binding: string | null;
  readonly usedPct: number | null;
  readonly resetsAt: number | null;
  /** The window's average so far, per hour. */
  readonly burnPctPerH: number | null;
  /** Where the window ends at that pace. */
  readonly projectedPct: number | null;
  readonly runsOutAt: number | null;
  readonly readAt: number | null;
  /** Why there is no number, in the provider's or T3's words. */
  readonly problem: string | null;
}

export interface UsageDay {
  readonly day: string;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
}

export type UsageModel = Omit<UsageDay, "day"> & {
  readonly provider: string;
  readonly model: string;
};

export interface UsageHistory {
  readonly byDay: ReadonlyArray<UsageDay>;
  readonly byModel: ReadonlyArray<UsageModel>;
  readonly providers: ReadonlyArray<{
    readonly day: string;
    readonly provider: string;
    readonly totalTokens: number;
    readonly costUsd: number;
  }>;
  /** Why the history could not be read; what is above is then empty. */
  readonly problem: string | null;
}

export interface TokenSection {
  readonly limits: ReadonlyArray<PlanLimit>;
  /** Days are the last 30; the models are the ones used in the range asked for. */
  readonly history: UsageHistory;
  readonly work: WorkReport;
}

export interface DashboardThread {
  readonly id: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly title: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly status: string;
  readonly branch: string | null;
  readonly updatedAt: string;
}

export interface DashboardSite {
  readonly domain: string;
  readonly project: string | null;
  readonly requests: number;
  readonly pageViews: number;
  readonly uniques: number;
  readonly bytes: number;
  readonly cachedBytes: number;
  readonly threats: number;
  readonly status4xx: number;
  readonly status5xx: number;
  readonly dailyRequests: ReadonlyArray<number>;
}

export interface DashboardWorker {
  readonly name: string;
  readonly project: string | null;
  readonly requests: number;
  readonly errors: number;
  readonly cpuP50Ms: number | null;
  readonly cpuP99Ms: number | null;
}

/** Cloudflare's numbers for the last week, out of the telemetry files. */
export interface DashboardWeb {
  readonly readAt: string | null;
  readonly sites: ReadonlyArray<DashboardSite>;
  readonly days: ReadonlyArray<{
    readonly date: string;
    readonly requests: number;
    readonly pageViews: number;
    readonly uniques: number;
  }>;
  readonly workers: ReadonlyArray<DashboardWorker>;
}

export interface HomeSection {
  readonly limits: ReadonlyArray<PlanLimit>;
  readonly history: Pick<UsageHistory, "byDay" | "problem">;
  readonly work: Pick<
    WorkReport,
    | "totals"
    | "threadsScanned"
    | "retryWasteMs"
    | "timeline"
    | "stages"
    | "leads"
    | "repeatedLoops"
    | "projects"
  >;
  readonly threads: ReadonlyArray<DashboardThread>;
  /** null when nothing on this machine collects it. */
  readonly web: DashboardWeb | null;
}

export interface WhiteboardSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly shapes: number;
}

export interface Whiteboard {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  /** Excalidraw's own elements. */
  readonly elements: ReadonlyArray<Record<string, unknown>>;
  /** Changes with each save, so one made from an older copy is refused instead of undoing the newer. */
  readonly revision: string;
}

/** `revision` is the copy the edit started from; null makes a new board. */
export type WhiteboardSave = Pick<Whiteboard, "title" | "elements"> & {
  readonly revision: string | null;
};
