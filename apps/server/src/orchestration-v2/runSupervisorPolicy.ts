/**
 * Pure observation-only state machine for RunSupervisor.
 * Emits deterministic telemetry facts (repeated polls, repeated failures without
 * intervening edits, long-silent command durations) without steering live threads.
 */

export interface SupervisorObservation {
  readonly kind: "observe";
  readonly factCode: "poll_repeated" | "failure_repeated" | "silent_command_duration";
  readonly dedupeKey: string;
  readonly evidence: string;
  readonly count: number;
  readonly ownedEditEpoch: number;
  readonly editedFileCount: number;
  readonly silentMs?: number;
  readonly exitCode?: number | null;
}

export interface SupervisorRunState {
  readonly threadId: string;
  readonly runId: string | null;
  readonly isDelegate: boolean;
  readonly parentThreadId: string | null;
  ownedEditEpoch: number;
  editedFiles: Set<string>;
  /** Map failure fingerprint -> repeat counters since last owned-file edit. */
  failureHits: Map<
    string,
    {
      count: number;
      lastEditEpoch: number;
      lastExitCode: number | null;
      reportedAtCount: number | null;
    }
  >;
  pollCounts: Map<string, { count: number; lastEditEpoch: number; reported: boolean }>;
  emittedDedupeKeys: Set<string>;
  observationCount: number;
}

export type SupervisorEventInput =
  | {
      readonly type: "new_turn";
      readonly runId?: string | null;
    }
  | {
      readonly type: "file_change";
      readonly fileName: string;
    }
  | {
      readonly type: "command_execution";
      readonly input: string;
      readonly output: string;
      readonly exitCode: number | null;
      readonly outputIndicatesFailure?: boolean;
      readonly occurredAt: string;
    }
  | {
      readonly type: "dynamic_tool";
      readonly toolName: string;
      readonly input?: unknown;
      readonly inputJson?: string;
      readonly occurredAt: string;
    };

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();
}

function isTempPath(fileName: string): boolean {
  const n = normalizePath(fileName);
  return n.includes("/temp/") || n.startsWith("/tmp/") || n.includes("/appdata/local/temp/");
}

function extractFailureFingerprint(cmd: string, exitCode: number | null): string {
  const normalizedCmd = cmd.replace(/\s+/g, " ").trim().slice(0, 120);
  return `${normalizedCmd}::exit=${exitCode ?? "unknown"}`;
}

export function createSupervisorRunState(input: {
  readonly threadId: string;
  readonly runId?: string | null;
  readonly isDelegate?: boolean;
  readonly parentThreadId?: string | null;
}): SupervisorRunState {
  return {
    threadId: input.threadId,
    runId: input.runId ?? null,
    isDelegate: input.isDelegate ?? false,
    parentThreadId: input.parentThreadId ?? null,
    ownedEditEpoch: 0,
    editedFiles: new Set(),
    failureHits: new Map(),
    pollCounts: new Map(),
    emittedDedupeKeys: new Set(),
    observationCount: 0,
  };
}

/**
 * Advance observation state for one normalized domain event.
 * Returns at most one deterministic observation fact (never a steer or escalation).
 */
export function evaluateSupervisorEvent(
  state: SupervisorRunState,
  event: SupervisorEventInput,
): SupervisorObservation | null {
  if (event.type === "new_turn") {
    state.failureHits.clear();
    state.pollCounts.clear();
    return null;
  }

  if (event.type === "file_change") {
    if (!isTempPath(event.fileName)) {
      state.editedFiles.add(normalizePath(event.fileName));
      state.ownedEditEpoch++;
      state.pollCounts.clear();
    }
    return null;
  }

  if (event.type === "dynamic_tool") {
    const bare = event.toolName.replace(/^.*__/, "").toLowerCase();
    if (/^(?:task_status|taskoutput|manage_task|manage_subagents)$/.test(bare)) {
      let target = "list";
      let action = "status";
      let parsed: Record<string, unknown> | null = null;
      if (event.input && typeof event.input === "object") {
        parsed = event.input as Record<string, unknown>;
      } else if (typeof event.inputJson === "string" && event.inputJson.trim()) {
        try {
          const obj = JSON.parse(event.inputJson);
          if (obj && typeof obj === "object") parsed = obj as Record<string, unknown>;
        } catch {
          // ignore malformed JSON
        }
      }
      if (parsed) {
        if (typeof parsed.action === "string") action = parsed.action.toLowerCase();
        const id = parsed.taskId ?? parsed.task_id ?? parsed.id ?? parsed.threadId;
        if (typeof id === "string" && id.trim()) target = id.trim().slice(0, 48);
      }
      if (
        action === "status" ||
        action === "list" ||
        action === "get" ||
        bare === "task_status" ||
        bare === "taskoutput"
      ) {
        const key = `${bare}:${target}`;
        const prev = state.pollCounts.get(key);
        const count = prev && prev.lastEditEpoch === state.ownedEditEpoch ? prev.count + 1 : 1;
        state.pollCounts.set(key, {
          count,
          lastEditEpoch: state.ownedEditEpoch,
          reported: prev?.reported ?? false,
        });
        if (count >= 2 && !prev?.reported) {
          state.pollCounts.get(key)!.reported = true;
          const dedupeKey = `poll:${key}:${state.ownedEditEpoch}`;
          if (!state.emittedDedupeKeys.has(dedupeKey)) {
            state.emittedDedupeKeys.add(dedupeKey);
            state.observationCount++;
            return {
              kind: "observe",
              factCode: "poll_repeated",
              dedupeKey,
              evidence: `${key} polled ${count}x without intervening edit`,
              count,
              ownedEditEpoch: state.ownedEditEpoch,
              editedFileCount: state.editedFiles.size,
            };
          }
        }
      }
    }
    return null;
  }

  // event.type === "command_execution"
  const cmd = String(event.input ?? "").trim();
  if (!cmd) return null;

  const failed =
    (event.exitCode !== null && event.exitCode !== 0) || event.outputIndicatesFailure === true;
  if (!failed) return null;

  const fp = extractFailureFingerprint(cmd, event.exitCode);
  const prev = state.failureHits.get(fp);
  if (!prev || prev.lastEditEpoch !== state.ownedEditEpoch) {
    state.failureHits.set(fp, {
      count: 1,
      lastEditEpoch: state.ownedEditEpoch,
      lastExitCode: event.exitCode,
      reportedAtCount: null,
    });
    return null;
  }

  prev.count += 1;
  prev.lastExitCode = event.exitCode;
  if (prev.reportedAtCount === null && prev.count >= 2) {
    const dedupeKey = `failure:${fp}:${state.ownedEditEpoch}`;
    if (!state.emittedDedupeKeys.has(dedupeKey)) {
      state.emittedDedupeKeys.add(dedupeKey);
      prev.reportedAtCount = prev.count;
      state.observationCount++;
      return {
        kind: "observe",
        factCode: "failure_repeated",
        dedupeKey,
        evidence: `${fp} repeated ${prev.count}x with no intervening file edit`,
        count: prev.count,
        ownedEditEpoch: state.ownedEditEpoch,
        editedFileCount: state.editedFiles.size,
        exitCode: event.exitCode,
      };
    }
  }
  return null;
}

export const SILENT_COMMAND_THRESHOLD_MS = 6 * 60 * 1000;

export function evaluateSilentCommandDuration(
  state: SupervisorRunState,
  cmd: {
    readonly itemId: string;
    readonly input: string;
    readonly silentMs: number;
  },
): SupervisorObservation | null {
  if (cmd.silentMs < SILENT_COMMAND_THRESHOLD_MS) return null;
  const dedupeKey = `silent_cmd:${cmd.itemId}`;
  if (state.emittedDedupeKeys.has(dedupeKey)) return null;
  state.emittedDedupeKeys.add(dedupeKey);
  state.observationCount++;
  const mins = Math.floor(cmd.silentMs / 60_000);
  const preview = cmd.input.replace(/\s+/g, " ").trim().slice(0, 140);
  return {
    kind: "observe",
    factCode: "silent_command_duration",
    dedupeKey,
    evidence: `command ${cmd.itemId} silent for ${mins}m: ${preview}`,
    count: 1,
    ownedEditEpoch: state.ownedEditEpoch,
    editedFileCount: state.editedFiles.size,
    silentMs: cmd.silentMs,
  };
}
