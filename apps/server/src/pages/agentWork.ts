// Where agents' time goes: every step of the newest threads sorted into stages, with what failed,
// waited, repeated or sounded stuck. Pure; workStore.ts reads the steps.
import type {
  FailureFamily,
  Hotspot,
  ModelWork,
  PhraseOutlier,
  ProjectWork,
  RepeatedCommand,
  ThoughtCategory,
  ToolTiming,
  UsageModel,
  WorkHour,
  WorkLead,
  WorkReport,
  WorkRun,
  WorkStage,
  WorkStageId,
} from "@t3tools/shared/pageSections";

const WAIT_PATTERN =
  /\b(sleep|start-sleep|timeout\s+\/t|watch-run\s+wait|--until|wait-process|wait\b|while\s*\(|until\s|settimeout|poll)/i;

const READ_CMD_PATTERN =
  /^\s*(?:cd\s+[^;&|]+[;&|]+\s*)*(cat|rg|ripgrep|grep|find|fd|ls|dir|tree|head|tail|wc|stat|file|which|where|pwd|get-childitem|get-content|select-string|git\s+(status|log|diff|show|branch|rev-parse)|sed\s+-n|awk\b)/i;

const READ_TOOL_PATTERN =
  /^(read|view|grep|glob|find|search|list|ls|outline|inspect|get|fetch|snapshot|screenshot|dir|file_read|read_file|view_file|grep_search|find_by_name|list_dir)/i;

const EDIT_TOOL_PATTERN =
  /^(edit|write|replace|patch|apply|create|delete|remove|multi_edit|multiedit|edit_file|write_file|replace_file_content|multi_replace_file_content)/i;

const WAIT_TOOL_PATTERN = /^(wait|sleep|schedule|poll|timer|waitfor)/i;

const STAGES: Array<{ id: WorkStageId; label: string }> = [
  { id: "context_read", label: "Context & Read" },
  { id: "reasoning", label: "Reasoning" },
  { id: "doc_drift", label: "Doc & Rule Drift" },
  { id: "edit_patch", label: "Edit & Patch" },
  { id: "build_shell", label: "Build & Shell" },
  { id: "wait_poll", label: "Wait & Poll" },
  { id: "retry_fail", label: "Retry & Fail" },
];

const STAGE_LABEL = new Map<WorkStageId, string>(STAGES.map((s) => [s.id, s.label]));

const THOUGHT_RULES: Array<{
  category: Exclude<ThoughtCategory, "routine">;
  pattern: RegExp;
  weight: number;
}> = [
  {
    category: "doc_or_rule_drift",
    pattern:
      /\b(agents\.md|claude\.md|rejected-fixes|stale|outdated|contradict|wrong path|missing doc|doc drift|memo wake|rule says|skill says|doesn'?t exist anymore|moved to)\b/i,
    weight: 2.2,
  },
  {
    category: "stuck_or_confusion",
    pattern:
      /\b(wait,|hold on|weird|unexpected|doesn'?t match|still failing|why is|why did|confused|mismatch|strange|not what i expected|broken|cannot find|no match|empty output|blank)\b/i,
    weight: 1.9,
  },
  {
    category: "retry_or_workaround",
    pattern:
      /\b(try again|retry|another approach|workaround|fallback|didn'?t work|failed again|let'?s try|instead of|backtrack|revert|undo|different way)\b/i,
    weight: 1.8,
  },
  {
    category: "tooling_or_env_friction",
    pattern:
      /\b(timed out|timeout|permission denied|access denied|not found|command not found|hanging|hung|locked|ebusy|eaddrinuse|worktree|path issue|escaping|powershell|killed|truncated|exit code [1-9])\b/i,
    weight: 2.0,
  },
  {
    category: "verification_and_proof",
    pattern:
      /\b(verify|confirm|measure|benchmark|test pass|check live|prove|smoke test|re-?run|regression|screenshot|dom check)\b/i,
    weight: 0.7,
  },
  {
    category: "architecture_and_planning",
    pattern:
      /\b(architecture|design|schema|refactor|cleanly|module|endpoint|pipeline|state machine|contract|interface)\b/i,
    weight: 0.6,
  },
];

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "into",
  "when",
  "then",
  "than",
  "what",
  "where",
  "which",
  "while",
  "about",
  "there",
  "their",
  "they",
  "them",
  "these",
  "those",
  "just",
  "need",
  "needs",
  "should",
  "would",
  "could",
  "also",
  "only",
  "make",
  "sure",
  "check",
  "first",
  "right",
  "now",
  "here",
  "look",
  "looks",
  "let",
  "lets",
  "can",
  "cant",
  "does",
  "doesnt",
  "dont",
  "didnt",
  "isnt",
  "was",
  "were",
  "are",
  "been",
  "being",
  "has",
  "had",
  "not",
  "but",
  "all",
  "any",
  "one",
  "two",
  "some",
  "more",
  "most",
  "very",
  "still",
  "already",
  "actually",
  "before",
  "after",
  "using",
  "used",
  "use",
  "run",
  "running",
  "file",
  "files",
  "line",
  "lines",
  "code",
  "output",
  "result",
  "see",
  "get",
  "set",
  "new",
  "checking",
  "weighing",
  "wondering",
  "whether",
  "going",
  "through",
  "working",
  "out",
  "how",
  "even",
  "though",
  "leaning",
  "toward",
  "want",
  "looking",
  "trying",
  "onto",
  "over",
  "under",
  "between",
  "against",
  "because",
  "since",
  "doing",
  "making",
  "getting",
  "taking",
  "seeing",
  "finding",
  "think",
  "thinking",
  "might",
  "seems",
  "seem",
  "appears",
  "rather",
  "instead",
  "however",
  "really",
  "probably",
  "maybe",
  "likely",
  "either",
  "neither",
  "both",
  "each",
  "every",
  "other",
  "another",
  "same",
  "different",
  "back",
  "down",
  "around",
  "away",
  "next",
  "last",
  "well",
  "best",
  "better",
  "good",
  "keep",
  "way",
  "thing",
  "things",
  "part",
  "case",
  "time",
  "without",
  "within",
  "during",
  "still",
  "much",
  "many",
  "such",
  "own",
  "its",
  "our",
  "your",
  "you",
  "who",
  "why",
  "its",
  "like",
  "know",
  "want",
  "says",
  "said",
  "told",
]);

function classifyThoughtText(text: string): ThoughtCategory[] {
  if (!text || text.trim().length < 8) return ["routine"];
  const hits: ThoughtCategory[] = [];
  for (const rule of THOUGHT_RULES) {
    if (rule.pattern.test(text)) hits.push(rule.category);
  }
  return hits.length > 0 ? hits : ["routine"];
}

function normalizeCommand(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/['"][a-f0-9-]{20,}['"]/gi, "<id>")
    .replace(/\b[a-f0-9]{16,}\b/gi, "<hex>")
    .trim()
    .slice(0, 180);
}

function commandFamily(raw: string): string {
  const clean = raw
    .replace(/^\s*(?:(?:Set-Location|cd)\s+[^;&|]+[;&|]+\s*)*/i, "")
    .replace(/^\s*(?:\$env:[A-Za-z0-9_]+\s*=\s*(?:"[^"]*"|'[^']*'|\S+)\s*;\s*)*/gi, "")
    .replace(/^\s*(?:env\s+)?(?:[A-Z_][A-Z0-9_]*=\S+\s+)*/g, "")
    .replace(/^[^a-zA-Z0-9./\\_-]+/, "")
    .trim();
  // If a shell snippet starts with a quoted fragment followed by `; <realCmd>`, jump to the real command
  const afterSemi = clean.match(/^[^;\n]{1,40}["']\s*;\s*(.+)$/);
  const effective = (afterSemi ? afterSemi[1]! : clean).trim();
  const tokens = effective.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "unknown";
  const bin = tokens[0]!
    .replace(/^["']|["';]+$/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
  const rawSub = tokens[1]?.replace(/^["']|["';]+$/g, "") ?? "";
  const sub =
    rawSub && !rawSub.startsWith("-") && rawSub.length <= 24 ? rawSub.replace(/^.*[\\/]/, "") : "";
  return sub ? `${bin} ${sub}` : bin || "unknown";
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

export function normalizeProvider(raw: string | null | undefined): string {
  const p = (raw ?? "unknown").toLowerCase().trim();
  if (p === "claudeagent" || p.startsWith("claude")) return "claude";
  if (p === "codexagent" || p.startsWith("codex")) return "codex";
  if (p.startsWith("antigravity")) return "antigravity";
  if (p.startsWith("opencode")) return "opencode";
  return p || "unknown";
}

export function normalizeModelName(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  const trimmed = raw.trim();
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function extractBigrams(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && w.length <= 28 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  const out = new Set<string>();
  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    if (a === b) continue;
    out.add(`${a} ${b}`);
  }
  return [...out];
}

export interface ThreadModel {
  readonly provider: string;
  readonly model: string;
}

/** One step as the store holds it. */
export interface WorkItem {
  readonly id: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly runId: string;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly toolName: string | null;
  readonly text: string | null;
  readonly input: string | null;
  readonly exitCode: number | null;
  readonly fileName: string | null;
  readonly failureMessage: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly durationMs: number;
}

type Seen = WorkItem & { readonly outlierFlags: string[] };
interface Spent {
  readonly provider: string;
  readonly model: string;
  totalTokens: number;
  outputTokens: number;
  costUsd: number;
}
type Hour = { -readonly [K in keyof WorkHour]: WorkHour[K] };

const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

const toRun = (i: Seen): WorkRun => {
  const said = i.input ?? i.text ?? i.failureMessage ?? i.fileName ?? i.title;
  return {
    id: i.id,
    threadId: i.threadId,
    threadTitle: i.threadTitle,
    projectTitle: i.projectTitle,
    type: i.type,
    status: i.status,
    toolName: i.toolName,
    exitCode: i.exitCode,
    durationMs: i.durationMs,
    startedAt: i.startedAt,
    outlierFlags: i.outlierFlags,
    input: said === null ? null : cut(said, 280),
  };
};

export function analyzeWork(
  items: WorkItem[],
  opts: {
    readonly windowDays: number;
    readonly threadsScanned: number;
    readonly threadModels: ReadonlyMap<string, ThreadModel>;
    readonly usage: ReadonlyArray<UsageModel>;
  },
): WorkReport {
  const thoughtBreakdown: Record<ThoughtCategory, { count: number; pct: number; totalMs: number }> =
    {
      stuck_or_confusion: { count: 0, pct: 0, totalMs: 0 },
      doc_or_rule_drift: { count: 0, pct: 0, totalMs: 0 },
      retry_or_workaround: { count: 0, pct: 0, totalMs: 0 },
      tooling_or_env_friction: { count: 0, pct: 0, totalMs: 0 },
      verification_and_proof: { count: 0, pct: 0, totalMs: 0 },
      architecture_and_planning: { count: 0, pct: 0, totalMs: 0 },
      routine: { count: 0, pct: 0, totalMs: 0 },
    };

  const totals = {
    thoughts: 0,
    commands: 0,
    toolCalls: 0,
    fileChanges: 0,
    errors: 0,
    compactions: 0,
    interrupts: 0,
    totalDurationMs: 0,
    waitSmellMs: 0,
    failedCommands: 0,
  };

  const toolBuckets = new Map<
    string,
    { kind: ToolTiming["kind"]; durations: number[]; failedCount: number; totalMs: number }
  >();
  const failureFamiliesMap = new Map<
    string,
    {
      count: number;
      threads: Set<string>;
      sampleCommand: string;
      sampleExitCode: number | null;
      totalMs: number;
      threadId: string;
    }
  >();
  const threadCmdCounts = new Map<
    string,
    {
      command: string;
      count: number;
      threadId: string;
      threadTitle: string;
      projectTitle: string;
      totalMs: number;
    }
  >();
  const phraseStats = new Map<
    string,
    {
      count: number;
      threads: Set<string>;
      categoryVotes: Map<ThoughtCategory, number>;
      sampleThought: string;
      sampleThreadId: string;
      sampleThreadTitle: string;
    }
  >();

  // Assembly line accumulators
  const stageAccum = new Map<
    WorkStageId,
    {
      durations: number[];
      totalMs: number;
      failCount: number;
      wastedMs: number;
      toolCounts: Map<string, number>;
      projectMs: Map<string, number>;
    }
  >();
  for (const s of STAGES) {
    stageAccum.set(s.id, {
      durations: [],
      totalMs: 0,
      failCount: 0,
      wastedMs: 0,
      toolCounts: new Map(),
      projectMs: new Map(),
    });
  }

  // Hot spot accumulator: key = stage::projectTitle::label
  const clusterMap = new Map<
    string,
    {
      stage: WorkStageId;
      project: string;
      label: string;
      sampleDetail: string;
      durations: number[];
      calls: number;
      failedCalls: number;
      totalMs: number;
      wastedMs: number;
      loops: number;
      sampleThreadId: string | null;
      sampleThreadTitle: string | null;
    }
  >();

  // Project budget accumulator
  const projectMap = new Map<
    string,
    {
      projectId: string | null;
      projectTitle: string;
      threads: Set<string>;
      items: number;
      commands: number;
      failedCommands: number;
      totalMs: number;
      wastedMs: number;
      loops: number;
    }
  >();

  // Per-model reliability accumulator
  const modelMap = new Map<
    string,
    {
      provider: string;
      model: string;
      threads: Set<string>;
      commands: number;
      failedCommands: number;
      runOutcomes: Map<string, boolean>; // runKey -> endedFailed
    }
  >();

  const waitSmells: Seen[] = [];
  const enriched: Seen[] = [];
  const bucketMap = new Map<string, Hour>();
  const bucketLen = opts.windowDays <= 7 ? 13 : 10; // hourly for <=7d, daily for >7d
  let retryWasteMs = 0;

  for (const raw of items) {
    const item: Seen = { ...raw, outlierFlags: [] };
    totals.totalDurationMs += item.durationMs;
    const bKey = (item.startedAt || item.updatedAt || "").slice(0, bucketLen) || "unknown";
    const tbk = bucketMap.get(bKey) ?? {
      bucket: bKey,
      commands: 0,
      failedCommands: 0,
      thoughts: 0,
      frictionThoughts: 0,
      toolCalls: 0,
    };
    bucketMap.set(bKey, tbk);

    let stage: WorkStageId = "build_shell";
    let stageFailed = false;
    let stageWasted = false;
    let stageToolLabel = item.type;
    let clusterDetail = item.title || item.input || item.text || item.type;
    let isLoopRepeat = false;

    if (item.type === "reasoning") {
      totals.thoughts++;
      tbk.thoughts++;
      const cats = classifyThoughtText(item.text ?? "");
      for (const c of cats) {
        thoughtBreakdown[c].count++;
        thoughtBreakdown[c].totalMs += item.durationMs;
      }
      const primaryCat = cats[0] ?? "routine";
      const isFriction = cats.some(
        (c) =>
          c === "stuck_or_confusion" ||
          c === "doc_or_rule_drift" ||
          c === "retry_or_workaround" ||
          c === "tooling_or_env_friction",
      );
      if (isFriction) {
        tbk.frictionThoughts++;
        item.outlierFlags.push(
          ...cats.filter(
            (c) =>
              c !== "routine" &&
              c !== "verification_and_proof" &&
              c !== "architecture_and_planning",
          ),
        );
        if (item.text) {
          for (const bg of extractBigrams(item.text.slice(0, 700))) {
            const st = phraseStats.get(bg) ?? {
              count: 0,
              threads: new Set<string>(),
              categoryVotes: new Map<ThoughtCategory, number>(),
              sampleThought: item.text.slice(0, 220),
              sampleThreadId: item.threadId,
              sampleThreadTitle: item.threadTitle,
            };
            st.count++;
            st.threads.add(item.threadId);
            st.categoryVotes.set(primaryCat, (st.categoryVotes.get(primaryCat) ?? 0) + 1);
            phraseStats.set(bg, st);
          }
        }
      }
      if (cats.includes("doc_or_rule_drift")) {
        stage = "doc_drift";
        stageWasted = true;
        stageToolLabel = "thought:doc_drift";
      } else if (isFriction) {
        stage = "retry_fail";
        stageWasted = true;
        stageToolLabel = `thought:${primaryCat}`;
      } else {
        stage = "reasoning";
        stageToolLabel = `thought:${primaryCat}`;
      }
      clusterDetail = (item.text ?? "reasoning").replace(/\s+/g, " ").slice(0, 120);

      const tb = toolBuckets.get("reasoning") ?? {
        kind: "reasoning",
        durations: [],
        failedCount: 0,
        totalMs: 0,
      };
      tb.durations.push(item.durationMs);
      tb.totalMs += item.durationMs;
      toolBuckets.set("reasoning", tb);
    } else if (item.type === "command_execution") {
      totals.commands++;
      tbk.commands++;
      const fam = commandFamily(item.input ?? "");
      const failed = item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0);
      stageToolLabel = fam;
      clusterDetail = (item.input ?? fam).replace(/\s+/g, " ").slice(0, 120);

      if (failed) {
        totals.failedCommands++;
        tbk.failedCommands++;
        item.outlierFlags.push(`exit_${item.exitCode ?? "fail"}`);
        const ff = failureFamiliesMap.get(fam) ?? {
          count: 0,
          threads: new Set<string>(),
          sampleCommand: (item.input ?? "").slice(0, 180),
          sampleExitCode: item.exitCode,
          totalMs: 0,
          threadId: item.threadId,
        };
        ff.count++;
        ff.threads.add(item.threadId);
        ff.totalMs += item.durationMs;
        failureFamiliesMap.set(fam, ff);
      }

      const isWait = Boolean(item.input && WAIT_PATTERN.test(item.input));
      if (isWait) {
        item.outlierFlags.push("wait_smell");
        totals.waitSmellMs += item.durationMs;
        waitSmells.push(item);
      }

      if (item.input) {
        const norm = normalizeCommand(item.input);
        const key = `${item.threadId}::${norm}`;
        const prev = threadCmdCounts.get(key) ?? {
          command: norm,
          count: 0,
          threadId: item.threadId,
          threadTitle: item.threadTitle,
          projectTitle: item.projectTitle,
          totalMs: 0,
        };
        prev.count++;
        prev.totalMs += item.durationMs;
        threadCmdCounts.set(key, prev);
        if (prev.count >= 3) {
          isLoopRepeat = true;
        }
      }

      if (isWait) {
        stage = "wait_poll";
        stageFailed = failed;
        stageWasted = true;
      } else if (failed || isLoopRepeat) {
        stage = "retry_fail";
        stageFailed = failed;
        stageWasted = true;
      } else if (item.input && READ_CMD_PATTERN.test(item.input)) {
        stage = "context_read";
      } else {
        stage = "build_shell";
      }

      const key = `cmd:${fam}`;
      const tb = toolBuckets.get(key) ?? {
        kind: "command",
        durations: [],
        failedCount: 0,
        totalMs: 0,
      };
      tb.durations.push(item.durationMs);
      tb.totalMs += item.durationMs;
      if (failed) tb.failedCount++;
      toolBuckets.set(key, tb);
    } else if (item.type === "dynamic_tool") {
      totals.toolCalls++;
      tbk.toolCalls++;
      const name = item.toolName || item.title?.split(" ")[0] || "tool";
      const failed = item.status === "failed";
      stageToolLabel = name;
      clusterDetail = (item.title || item.input || name).replace(/\s+/g, " ").slice(0, 120);
      if (failed) {
        item.outlierFlags.push("tool_failed");
        stage = "retry_fail";
        stageFailed = true;
        stageWasted = true;
      } else if (WAIT_TOOL_PATTERN.test(name)) {
        stage = "wait_poll";
        stageWasted = true;
      } else if (EDIT_TOOL_PATTERN.test(name)) {
        stage = "edit_patch";
      } else if (READ_TOOL_PATTERN.test(name)) {
        stage = "context_read";
      } else {
        stage = "build_shell";
      }

      const tb = toolBuckets.get(name) ?? {
        kind: "tool",
        durations: [],
        failedCount: 0,
        totalMs: 0,
      };
      tb.durations.push(item.durationMs);
      tb.totalMs += item.durationMs;
      if (failed) tb.failedCount++;
      toolBuckets.set(name, tb);
    } else if (item.type === "file_change") {
      totals.fileChanges++;
      stage = "edit_patch";
      stageFailed = item.status === "failed";
      stageWasted = stageFailed;
      stageToolLabel = "file_change";
      clusterDetail = item.fileName || item.title || "file edit";
      const tb = toolBuckets.get("file_change") ?? {
        kind: "file_change",
        durations: [],
        failedCount: 0,
        totalMs: 0,
      };
      tb.durations.push(item.durationMs);
      tb.totalMs += item.durationMs;
      toolBuckets.set("file_change", tb);
    } else if (item.type === "error") {
      totals.errors++;
      item.outlierFlags.push("provider_error");
      stage = "retry_fail";
      stageFailed = true;
      stageWasted = true;
      stageToolLabel = "provider_error";
      clusterDetail = (item.failureMessage || item.text || "Provider error").slice(0, 120);
    } else if (item.type === "compaction") {
      totals.compactions++;
      item.outlierFlags.push("compaction");
      stage = "doc_drift";
      stageWasted = true;
      stageToolLabel = "compaction";
      clusterDetail = "Context window compaction";
    } else if (item.type === "run_interrupt_request") {
      totals.interrupts++;
      item.outlierFlags.push("interrupted");
      stage = "retry_fail";
      stageFailed = true;
      stageWasted = true;
      stageToolLabel = "interrupt";
      clusterDetail = "Run interrupted";
    }

    if (stageWasted) {
      retryWasteMs += item.durationMs;
    }

    // Update assembly line stage bucket
    const stAcc = stageAccum.get(stage)!;
    stAcc.durations.push(item.durationMs);
    stAcc.totalMs += item.durationMs;
    if (stageFailed) stAcc.failCount++;
    if (stageWasted) stAcc.wastedMs += item.durationMs;
    stAcc.toolCounts.set(stageToolLabel, (stAcc.toolCounts.get(stageToolLabel) ?? 0) + 1);
    stAcc.projectMs.set(
      item.projectTitle,
      (stAcc.projectMs.get(item.projectTitle) ?? 0) + Math.max(item.durationMs, 1),
    );

    // Update hot spot cluster
    const cKey = `${stage}::${item.projectTitle}::${stageToolLabel}`;
    const cl = clusterMap.get(cKey) ?? {
      stage,
      project: item.projectTitle,
      label: stageToolLabel,
      sampleDetail: clusterDetail,
      durations: [],
      calls: 0,
      failedCalls: 0,
      totalMs: 0,
      wastedMs: 0,
      loops: 0,
      sampleThreadId: item.threadId,
      sampleThreadTitle: item.threadTitle,
    };
    cl.durations.push(item.durationMs);
    cl.calls++;
    if (stageFailed) cl.failedCalls++;
    cl.totalMs += item.durationMs;
    if (stageWasted) cl.wastedMs += item.durationMs;
    if (isLoopRepeat) cl.loops++;
    if (item.durationMs >= (cl.durations[0] ?? 0)) {
      cl.sampleThreadId = item.threadId;
      cl.sampleThreadTitle = item.threadTitle;
      if (clusterDetail) cl.sampleDetail = clusterDetail;
    }
    clusterMap.set(cKey, cl);

    // Update project budget
    const pKey = item.projectId ?? item.projectTitle;
    const pj = projectMap.get(pKey) ?? {
      projectId: item.projectId,
      projectTitle: item.projectTitle,
      threads: new Set<string>(),
      items: 0,
      commands: 0,
      failedCommands: 0,
      totalMs: 0,
      wastedMs: 0,
      loops: 0,
    };
    pj.threads.add(item.threadId);
    pj.items++;
    if (item.type === "command_execution") {
      pj.commands++;
      if (stageFailed) pj.failedCommands++;
    }
    pj.totalMs += item.durationMs;
    if (stageWasted) pj.wastedMs += item.durationMs;
    if (isLoopRepeat) pj.loops++;
    projectMap.set(pKey, pj);

    // Update per-model reliability
    const tm = opts.threadModels.get(item.threadId);
    if (tm) {
      const mKey = `${tm.provider}::${tm.model}`;
      const mm = modelMap.get(mKey) ?? {
        provider: tm.provider,
        model: tm.model,
        threads: new Set<string>(),
        commands: 0,
        failedCommands: 0,
        runOutcomes: new Map<string, boolean>(),
      };
      mm.threads.add(item.threadId);
      if (item.type === "command_execution") {
        mm.commands++;
        const failed = item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0);
        if (failed) mm.failedCommands++;
        mm.runOutcomes.set(`${item.threadId}::${item.runId}`, failed);
      } else if (item.type === "error") {
        mm.runOutcomes.set(`${item.threadId}::${item.runId}`, true);
      }
      modelMap.set(mKey, mm);
    }

    enriched.push(item);
  }

  // Finalize thought percentages
  if (totals.thoughts > 0) {
    for (const key of Object.keys(thoughtBreakdown) as ThoughtCategory[]) {
      thoughtBreakdown[key].pct =
        Math.round((thoughtBreakdown[key].count / totals.thoughts) * 1000) / 10;
    }
  }

  // Tool stats + flag duration outliers (> 3x median and > 15s, or > 60s)
  const toolMedianMap = new Map<string, number>();
  const toolStats: ToolTiming[] = [];
  for (const [name, b] of toolBuckets.entries()) {
    const sorted = [...b.durations].sort((a, c) => a - c);
    const med = percentile(sorted, 0.5);
    toolMedianMap.set(name, med);
    toolStats.push({
      name: name.startsWith("cmd:") ? name.slice(4) : name,
      kind: b.kind,
      count: b.durations.length,
      failedCount: b.failedCount,
      totalMs: b.totalMs,
      medianMs: med,
      p95Ms: percentile(sorted, 0.95),
      maxMs: sorted[sorted.length - 1] ?? 0,
    });
  }
  toolStats.sort((a, b) => b.totalMs - a.totalMs);

  for (const item of enriched) {
    if (item.durationMs >= 60_000) {
      item.outlierFlags.push("slow_over_60s");
    } else if (item.durationMs >= 15_000) {
      const key =
        item.type === "command_execution"
          ? `cmd:${commandFamily(item.input ?? "")}`
          : item.type === "dynamic_tool"
            ? item.toolName || "tool"
            : item.type;
      const med = toolMedianMap.get(key) ?? 1000;
      if (item.durationMs > Math.max(med * 3, 15_000)) {
        item.outlierFlags.push("slow_outlier");
      }
    }
  }

  // Finalize Assembly Line (7 stages)
  const totalStageMs = Math.max(1, totals.totalDurationMs);
  const stages: WorkStage[] = STAGES.map(({ id, label }) => {
    const acc = stageAccum.get(id)!;
    const count = acc.durations.length;
    const sorted = [...acc.durations].sort((a, b) => a - b);
    const p50Ms = percentile(sorted, 0.5);
    const p95Ms = percentile(sorted, 0.95);
    const sharePct =
      totals.totalDurationMs > 0 ? Math.round((acc.totalMs / totalStageMs) * 1000) / 10 : 0;
    const failPct = count > 0 ? Math.round((acc.failCount / count) * 1000) / 10 : 0;

    let topTool: string | null = null;
    let topToolCount = 0;
    for (const [tool, cnt] of acc.toolCounts.entries()) {
      if (cnt > topToolCount) {
        topToolCount = cnt;
        topTool = tool;
      }
    }
    let topProject: string | null = null;
    let topProjMs = 0;
    for (const [proj, ms] of acc.projectMs.entries()) {
      if (ms > topProjMs) {
        topProjMs = ms;
        topProject = proj;
      }
    }

    const isWasteStage = id === "retry_fail" || id === "wait_poll" || id === "doc_drift";
    let severity: WorkStage["severity"] = "ok";
    if (isWasteStage) {
      if (acc.wastedMs >= 180_000 || sharePct >= 14 || failPct >= 25) severity = "hot";
      else if (count > 0 && (acc.wastedMs >= 30_000 || sharePct >= 5 || acc.failCount >= 5))
        severity = "warn";
    } else {
      if (failPct >= 25) severity = "hot";
      else if (failPct >= 12) severity = "warn";
    }

    return {
      id,
      label,
      count,
      totalMs: acc.totalMs,
      sharePct,
      p50Ms,
      p95Ms,
      failCount: acc.failCount,
      failPct,
      wastedMs: acc.wastedMs,
      topTool,
      topProject,
      severity,
    };
  });

  // Hot spots: up to 40 clusters across the stages
  const scoredClusters = [...clusterMap.entries()].map(([id, cl]) => {
    const sorted = [...cl.durations].sort((a, b) => a - b);
    const p95Ms = percentile(sorted, 0.95);
    const failPct = cl.calls > 0 ? Math.round((cl.failedCalls / cl.calls) * 1000) / 10 : 0;
    const impact =
      cl.wastedMs * 2 + cl.totalMs + cl.failedCalls * 8_000 + cl.loops * 12_000 + cl.calls * 500;
    return { id, cl, p95Ms, failPct, impact };
  });
  scoredClusters.sort((a, b) => b.impact - a.impact);

  // Guarantee stage coverage first (up to 4 top clusters per populated stage), then fill to 40
  const chosenIds = new Set<string>();
  const chosen: typeof scoredClusters = [];
  for (const s of STAGES) {
    let added = 0;
    for (const sc of scoredClusters) {
      if (sc.cl.stage !== s.id) continue;
      if (chosenIds.has(sc.id)) continue;
      chosen.push(sc);
      chosenIds.add(sc.id);
      added++;
      if (added >= 4) break;
    }
  }
  for (const sc of scoredClusters) {
    if (chosen.length >= 40) break;
    if (chosenIds.has(sc.id)) continue;
    chosen.push(sc);
    chosenIds.add(sc.id);
  }

  const hotspots: Hotspot[] = chosen.map(({ id, cl, p95Ms, failPct }) => ({
    id,
    stage: cl.stage,
    stageLabel: STAGE_LABEL.get(cl.stage) ?? cl.stage,
    project: cl.project,
    label: cl.label,
    detail: cl.sampleDetail,
    calls: cl.calls,
    failPct,
    loops: cl.loops,
    p95Ms,
    totalMs: cl.totalMs,
    wastedMs: cl.wastedMs,
    sampleThreadId: cl.sampleThreadId,
    severity:
      failPct >= 25 || cl.loops >= 3 || cl.wastedMs >= 60_000
        ? "hot"
        : failPct >= 10 || cl.loops >= 1 || cl.wastedMs >= 15_000 || p95Ms >= 20_000
          ? "warn"
          : "ok",
  }));

  // Finalize Project Budgets (top 8 active projects)
  const projects: ProjectWork[] = [...projectMap.values()]
    .sort((a, b) => b.totalMs - a.totalMs || b.items - a.items)
    .slice(0, 8)
    .map((p) => {
      const failPct = p.commands > 0 ? Math.round((p.failedCommands / p.commands) * 1000) / 10 : 0;
      const sharePct =
        totals.totalDurationMs > 0 ? Math.round((p.totalMs / totalStageMs) * 1000) / 10 : 0;
      const wasteRatio = p.totalMs > 0 ? p.wastedMs / p.totalMs : 0;
      const status: ProjectWork["status"] =
        failPct >= 20 || wasteRatio >= 0.35 || p.loops >= 6
          ? "hot"
          : failPct >= 10 || wasteRatio >= 0.18 || p.loops >= 2
            ? "watch"
            : "ok";
      return {
        projectId: p.projectId,
        projectTitle: p.projectTitle,
        threads: p.threads.size,
        items: p.items,
        totalMs: p.totalMs,
        wastedMs: p.wastedMs,
        failPct,
        loops: p.loops,
        sharePct,
        status,
      };
    });

  // Finalize Model Reliability (join scanned thread model stats with token history)
  const histByExact = new Map<string, Spent>();
  const histByModelOnly = new Map<string, Spent>();
  for (const h of opts.usage) {
    const prov = normalizeProvider(h.provider);
    const mod = normalizeModelName(h.model);
    const key = `${prov}::${mod}`;
    const prev = histByExact.get(key);
    if (prev) {
      prev.totalTokens += h.totalTokens;
      prev.outputTokens += h.outputTokens;
      prev.costUsd += h.costUsd;
    } else {
      histByExact.set(key, {
        provider: prov,
        model: mod,
        totalTokens: h.totalTokens,
        outputTokens: h.outputTokens,
        costUsd: h.costUsd,
      });
    }
    const prevM = histByModelOnly.get(mod);
    if (!prevM || h.totalTokens > prevM.totalTokens) {
      histByModelOnly.set(mod, {
        provider: prov,
        model: mod,
        totalTokens: h.totalTokens,
        outputTokens: h.outputTokens,
        costUsd: h.costUsd,
      });
    }
  }

  const usedHistKeys = new Set<string>();
  const models: ModelWork[] = [];

  // Pass 1: exact (provider, model) matches first so a provider never steals another provider's spend
  const matchedHistByModelKey = new Map<string, Spent | null>();
  for (const [key] of modelMap.entries()) {
    const exact = histByExact.get(key);
    if (exact) {
      matchedHistByModelKey.set(key, exact);
      usedHistKeys.add(key);
    }
  }
  // Pass 2: same-provider prefix match (e.g. antigravity::claude-opus-5-5 -> antigravity::claude-opus-5-5-high),
  // then unclaimed model-name fallback
  for (const [key, mm] of modelMap.entries()) {
    if (matchedHistByModelKey.has(key)) continue;
    let found: Spent | null = null;
    for (const [hk, hv] of histByExact.entries()) {
      if (usedHistKeys.has(hk)) continue;
      if (
        hv.provider === mm.provider &&
        (hv.model.startsWith(mm.model) || mm.model.startsWith(hv.model))
      ) {
        found = hv;
        usedHistKeys.add(hk);
        break;
      }
    }
    if (!found) {
      const byMod = histByModelOnly.get(mm.model);
      if (byMod && !usedHistKeys.has(`${byMod.provider}::${byMod.model}`)) {
        found = byMod;
        usedHistKeys.add(`${byMod.provider}::${byMod.model}`);
      }
    }
    matchedHistByModelKey.set(key, found);
  }

  for (const [key, mm] of modelMap.entries()) {
    const hist = matchedHistByModelKey.get(key) ?? null;
    const threadCount = mm.threads.size;
    const totalRuns = mm.runOutcomes.size;
    let failedRuns = 0;
    for (const endedFailed of mm.runOutcomes.values()) {
      if (endedFailed) failedRuns++;
    }
    const costUsd = Math.round((hist?.costUsd ?? 0) * 100) / 100;
    models.push({
      model: mm.model,
      provider: mm.provider,
      threads: threadCount,
      commands: mm.commands,
      attemptFailPct:
        mm.commands > 0 ? Math.round((mm.failedCommands / mm.commands) * 1000) / 10 : 0,
      finalFailPct: totalRuns > 0 ? Math.round((failedRuns / totalRuns) * 1000) / 10 : 0,
      totalTokens: hist?.totalTokens ?? 0,
      outputTokens: hist?.outputTokens ?? 0,
      costUsd,
      costPerThread: threadCount > 0 ? Math.round((costUsd / threadCount) * 100) / 100 : 0,
    });
  }
  // Include top-spend models from history that weren't in the scanned subset so spend visibility is complete
  for (const [key, h] of histByExact.entries()) {
    if (usedHistKeys.has(key)) continue;
    if (h.totalTokens <= 0) continue;
    models.push({
      model: h.model,
      provider: h.provider,
      threads: 0,
      commands: 0,
      attemptFailPct: 0,
      finalFailPct: 0,
      totalTokens: h.totalTokens,
      outputTokens: h.outputTokens,
      costUsd: Math.round(h.costUsd * 100) / 100,
      costPerThread: 0,
    });
  }
  models.sort(
    (a, b) => b.costUsd - a.costUsd || b.commands - a.commands || b.totalTokens - a.totalTokens,
  );

  const retryWastePct =
    totals.totalDurationMs > 0 ? Math.round((retryWasteMs / totalStageMs) * 1000) / 10 : 0;

  const slowestItems = [...enriched]
    .filter((i) => i.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 30);

  waitSmells.sort((a, b) => b.durationMs - a.durationMs);

  const repeatedLoops: RepeatedCommand[] = [...threadCmdCounts.values()]
    .filter((c) => c.count >= 3)
    .sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)
    .slice(0, 25);

  const failureFamilies: FailureFamily[] = [...failureFamiliesMap.entries()]
    .map(([family, v]) => ({
      family,
      count: v.count,
      threads: v.threads.size,
      sampleCommand: v.sampleCommand,
      sampleExitCode: v.sampleExitCode,
      totalMs: v.totalMs,
      threadId: v.threadId,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);

  const phraseOutliers: PhraseOutlier[] = [...phraseStats.entries()]
    .filter(([, v]) => v.count >= 3 && v.threads.size >= 2)
    .map(([phrase, v]) => {
      let topCat: ThoughtCategory = "stuck_or_confusion";
      let topVotes = -1;
      for (const [cat, votes] of v.categoryVotes.entries()) {
        if (votes > topVotes) {
          topVotes = votes;
          topCat = cat;
        }
      }
      const weight = THOUGHT_RULES.find((r) => r.category === topCat)?.weight ?? 1.5;
      const score = Math.round(v.threads.size * Math.log2(v.count + 1) * weight * 10) / 10;
      return {
        phrase,
        count: v.count,
        threadCount: v.threads.size,
        category: topCat,
        score,
        sampleThought: v.sampleThought,
        sampleThreadId: v.sampleThreadId,
        sampleThreadTitle: v.sampleThreadTitle,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);

  // Synthesize concrete Optimization Leads
  const leads: WorkLead[] = [];
  if (failureFamilies.length > 0) {
    const top = failureFamilies[0]!;
    leads.push({
      id: `fail-${top.family}`,
      severity: top.count >= 10 ? "high" : "medium",
      area: "commands",
      title: `Recurring failures in \`${top.family}\``,
      evidence: `${top.count} failed runs across ${top.threads} threads (e.g. "${top.sampleCommand.slice(0, 90)}")`,
      wastedMinutes: Math.round((top.totalMs / 60000) * 10) / 10,
      occurrences: top.count,
      sampleThreadIds: [top.threadId],
    });
  }
  if (repeatedLoops.length > 0) {
    const top = repeatedLoops[0]!;
    leads.push({
      id: `loop-${top.threadId.slice(0, 12)}`,
      severity: top.count >= 6 ? "high" : "medium",
      area: "agents",
      title: `Repeated command loop (${top.count}x in one thread)`,
      evidence: `"${top.command.slice(0, 100)}" ran ${top.count} times in ${top.projectTitle} / ${top.threadTitle}`,
      wastedMinutes: Math.round((top.totalMs / 60000) * 10) / 10,
      occurrences: top.count,
      sampleThreadIds: [top.threadId],
    });
  }
  if (waitSmells.length > 0 && totals.waitSmellMs >= 30_000) {
    leads.push({
      id: "wait-smells",
      severity: totals.waitSmellMs >= 300_000 ? "high" : "medium",
      area: "tooling",
      title: `Shell waits and polling burned ${Math.round(totals.waitSmellMs / 6000) / 10} min`,
      evidence: `${waitSmells.length} wait/sleep/poll commands; worst single wait was ${Math.round(waitSmells[0]!.durationMs / 1000)}s`,
      wastedMinutes: Math.round((totals.waitSmellMs / 60000) * 10) / 10,
      occurrences: waitSmells.length,
      sampleThreadIds: [...new Set(waitSmells.slice(0, 4).map((w) => w.threadId))],
    });
  }
  if (thoughtBreakdown.doc_or_rule_drift.count >= 3) {
    const docPhrases = phraseOutliers.filter((p) => p.category === "doc_or_rule_drift").slice(0, 3);
    leads.push({
      id: "doc-drift",
      severity: thoughtBreakdown.doc_or_rule_drift.count >= 15 ? "high" : "medium",
      area: "docs",
      title: `${thoughtBreakdown.doc_or_rule_drift.count} agent thoughts flagged doc or rule friction`,
      evidence:
        docPhrases.length > 0
          ? `Top repeating phrases: ${docPhrases.map((p) => `"${p.phrase}" (${p.count}x)`).join(", ")}`
          : "Agents repeatedly questioned AGENTS.md, paths, or rules in reasoning blocks",
      wastedMinutes: Math.round((thoughtBreakdown.doc_or_rule_drift.totalMs / 60000) * 10) / 10,
      occurrences: thoughtBreakdown.doc_or_rule_drift.count,
      sampleThreadIds: docPhrases.map((p) => p.sampleThreadId),
    });
  }
  if (totals.compactions >= 5 || totals.interrupts >= 5) {
    leads.push({
      id: "context-churn",
      severity: totals.compactions >= 15 ? "high" : "low",
      area: "context",
      title: `${totals.compactions} compactions and ${totals.interrupts} run interrupts`,
      evidence:
        "Long threads are compacting or getting interrupted; split scopes earlier into fresh delegates",
      wastedMinutes: 0,
      occurrences: totals.compactions + totals.interrupts,
      sampleThreadIds: [],
    });
  }
  if (phraseOutliers.length > 0) {
    const topP = phraseOutliers[0]!;
    leads.push({
      id: `phrase-${topP.phrase.replace(/\s+/g, "-")}`,
      severity: topP.threadCount >= 4 ? "high" : "low",
      area:
        topP.category === "doc_or_rule_drift"
          ? "docs"
          : topP.category === "tooling_or_env_friction"
            ? "tooling"
            : "agents",
      title: `Recurring thought outlier: "${topP.phrase}"`,
      evidence: `Appeared ${topP.count} times across ${topP.threadCount} threads (${topP.category.replace(/_/g, " ")})`,
      wastedMinutes: 0,
      occurrences: topP.count,
      sampleThreadIds: [topP.sampleThreadId],
    });
  }

  const timeline = [...bucketMap.values()]
    .filter((b) => b.bucket !== "unknown")
    .sort((a, b) => a.bucket.localeCompare(b.bucket));

  return {
    windowDays: opts.windowDays,
    threadsScanned: opts.threadsScanned,
    itemsScanned: enriched.length,
    totals,
    thoughtBreakdown,
    timeline,
    toolStats: toolStats.slice(0, 30).map((t) => ({ ...t, name: cut(t.name, 160) })),
    slowestItems: slowestItems.map(toRun),
    waitSmells: waitSmells.slice(0, 25).map(toRun),
    repeatedLoops,
    failureFamilies: failureFamilies.map((f) => ({ ...f, family: cut(f.family, 160) })),
    phraseOutliers,
    leads: leads.sort(
      (a, b) =>
        (a.severity === "high" ? 0 : 1) - (b.severity === "high" ? 0 : 1) ||
        b.wastedMinutes - a.wastedMinutes,
    ),
    recentItems: enriched
      .toSorted((a, b) => (b.startedAt ?? b.updatedAt).localeCompare(a.startedAt ?? a.updatedAt))
      .slice(0, 120)
      .map(toRun),
    stages,
    hotspots: hotspots.map((h) => ({ ...h, detail: cut(h.detail, 240) })),
    projects,
    models: models.slice(0, 12),
    retryWasteMs,
    retryWastePct,
  };
}
