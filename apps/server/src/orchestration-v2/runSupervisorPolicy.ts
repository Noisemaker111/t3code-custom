/**
 * Pure, provider-agnostic supervision state machine for T3 Code's single global RunSupervisor.
 * Shared by live `RunSupervisor.ts` and chronological offline replay over `statev2.sqlite`.
 */

export interface SupervisorScope {
  readonly ownedPaths: ReadonlyArray<string>;
  readonly excludedPaths: ReadonlyArray<string>;
  readonly excludedStems: ReadonlyArray<string>;
}

export interface ParentFixReceipt {
  readonly occurredAt: string;
  readonly summary: string;
  readonly tokens: ReadonlyArray<string>;
}

export type SupervisorAction =
  | {
      readonly kind: "steer_thread";
      readonly reasonCode:
        | "parent_fixed_baseline"
        | "ownership_boundary"
        | "baseline_confirmed"
        | "unchanged_frontier"
        | "poll_loop"
        | "silent_command_hang";
      readonly dedupeKey: string;
      readonly message: string;
      readonly evidence: string;
    }
  | {
      readonly kind: "escalate_parent";
      readonly reasonCode: "stalled_after_steer";
      readonly dedupeKey: string;
      readonly message: string;
      readonly evidence: string;
    };

export interface SupervisorRunState {
  readonly threadId: string;
  readonly runId: string | null;
  readonly isDelegate: boolean;
  readonly parentThreadId: string | null;
  scope: SupervisorScope;
  ownedEditEpoch: number;
  editedFiles: Set<string>;
  /** Map failure fingerprint -> metadata from its first/last occurrence. */
  failureHits: Map<
    string,
    {
      count: number;
      lastEditEpoch: number;
      lastFrontierKey: string;
      lastCmdHadDiagFlag: boolean;
      steeredAtCount: number | null;
      escalated: boolean;
    }
  >;
  recentFailures: string[];
  pollCounts: Map<string, { count: number; lastEditEpoch: number; steered: boolean }>;
  emittedDedupeKeys: Set<string>;
  steerCount: number;
  lastSteeredAtEpoch: number | null;
}

export type SupervisorEventInput =
  | {
      readonly type: "init_scope";
      readonly promptText: string;
    }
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
    }
  | {
      readonly type: "agent_text";
      readonly text: string;
      readonly occurredAt: string;
    };

const PATH_TOKEN_RE = /`([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+)`/g;
const CRATE_OR_FILE_RE = /`([a-z][a-z0-9_-]{3,40})`/g;
const GENERIC_EXCLUDE_TOKENS = new Set([
  "main",
  "trunk",
  "master",
  "origin",
  "cargo",
  "test",
  "tests",
  "build",
  "check",
  "clippy",
  "git",
  "true",
  "false",
  "null",
  "none",
  "auto",
  "default",
]);

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();
}

function fileStem(p: string): string {
  const base = p.split("/").pop() ?? p;
  return base.replace(/\.[a-z0-9]{1,8}$/i, "").toLowerCase();
}

/** Extract explicit owned and excluded (`DO NOT EDIT / DO NOT TOUCH`) paths from a task brief. */
export function parseSupervisorScope(promptText: string): SupervisorScope {
  const owned = new Set<string>();
  const excluded = new Set<string>();
  const excludedStems = new Set<string>();
  const lines = String(promptText ?? "").split(/\r?\n/);

  let inOwnedList = false;
  let inExcludedList = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      inOwnedList = false;
      inExcludedList = false;
      continue;
    }

    const isDoNotEditLine =
      /\b(?:do\s+not|don't|never)\s+(?:edit|touch|modify)\b/i.test(line) &&
      !/\b(?:do\s+not|don't|never)\s+break\b/i.test(line);
    const isOwnedHeader =
      /\b(?:only\s+edit|owned\s+files?|editable\s+files?|files?\s+you\s+own)\b/i.test(line) &&
      !isDoNotEditLine;

    if (isDoNotEditLine) {
      inExcludedList = true;
      inOwnedList = false;
    } else if (isOwnedHeader) {
      inOwnedList = true;
      inExcludedList = false;
    } else if (
      /^#{1,4}\s/.test(line) ||
      (/^\d+\.\s/.test(line) && !isDoNotEditLine && !isOwnedHeader)
    ) {
      inOwnedList = false;
      inExcludedList = false;
    }

    if (inExcludedList) {
      // Only extract paths from the explicit Do-NOT-edit line itself (or a plain bullet directly beneath a header ending in `:`).
      for (const m of line.matchAll(PATH_TOKEN_RE)) {
        const norm = normalizePath(m[1]!);
        excluded.add(norm);
        const st = fileStem(norm);
        if (st.length >= 4 && !GENERIC_EXCLUDE_TOKENS.has(st)) excludedStems.add(st);
      }
      for (const m of line.matchAll(CRATE_OR_FILE_RE)) {
        const tok = m[1]!.toLowerCase();
        if (!GENERIC_EXCLUDE_TOKENS.has(tok) && (tok.includes("-") || tok.includes("_"))) {
          excluded.add(tok);
          excludedStems.add(tok);
        }
      }
      if (!line.endsWith(":")) {
        inExcludedList = false;
      }
    } else if (inOwnedList) {
      for (const m of line.matchAll(PATH_TOKEN_RE)) {
        owned.add(normalizePath(m[1]!));
      }
    }
  }

  // Anything explicitly owned is NEVER excluded.
  const ownedStems = new Set([...owned].map(fileStem));
  for (const o of owned) excluded.delete(o);
  for (const os of ownedStems) excludedStems.delete(os);

  return {
    ownedPaths: [...owned],
    excludedPaths: [...excluded],
    excludedStems: [...excludedStems],
  };
}

/**
 * Extract normalized failure fingerprints + frontier summary from a shell command + output.
 * Works even when a wrapper script or pipe masks exitCode as 0.
 */
export function extractFailureFingerprints(input: string, output: string): string[] {
  const fps = new Set<string>();
  const out = String(output ?? "");
  const cmd = String(input ?? "");

  for (const m of out.matchAll(/\btest\s+([A-Za-z0-9_:.<>/-]{3,90})\s+\.\.\.\s+FAILED\b/g)) {
    fps.add(`rust-test:${m[1]}`);
  }
  for (const m of out.matchAll(
    /thread\s+'([A-Za-z0-9_:.<>/-]{3,90})'(?:\s*\(\d+\))?\s+panicked(?:\s+at\s+([^\r\n:]{3,80}:\d+))?/g,
  )) {
    fps.add(`rust-panic:${m[1]}`);
  }
  for (const m of out.matchAll(/\berror\[(E\d+)\]:\s*([^\r\n]{5,70})/g)) {
    fps.add(`rustc:${m[1]}:${m[2]!.trim().slice(0, 45)}`);
  }
  for (const m of out.matchAll(/\(fail\)\s+([^\r\n]{5,80})/g)) {
    fps.add(`bun-test:${m[1]!.trim().slice(0, 60)}`);
  }
  for (const m of out.matchAll(/---\s+FAIL:\s+([A-Za-z0-9_./-]{3,80})/g)) {
    fps.add(`go-test:${m[1]}`);
  }
  for (const m of out.matchAll(/\b([A-Za-z0-9_./-]+\.tsx?)\(\d+,\d+\):\s*error\s+(TS\d+)/g)) {
    fps.add(`tsc:${m[2]}:${m[1]!.split("/").pop()}`);
  }
  for (const m of out.matchAll(/\bFAILED\s+([A-Za-z0-9_./:-]{5,90})/g)) {
    if (m[1]!.includes("::") || m[1]!.includes(".py")) {
      fps.add(`pytest:${m[1]}`);
    }
  }

  // Fallback for explicit `--test <suite>` when `test result: FAILED` appears without named panic line.
  if (fps.size === 0 && /\btest result:\s*FAILED\b/i.test(out)) {
    const suite = /--test\s+([A-Za-z0-9_-]{3,70})/i.exec(cmd)?.[1];
    if (suite) fps.add(`rust-suite:${suite}`);
  }

  return [...fps];
}

/** Extract a specific panic/assertion detail so advancing to a DIFFERENT failure inside the same test counts as progress (R10!). */
export function extractFailureFrontierKey(
  output: string,
  fingerprints: ReadonlyArray<string>,
): string {
  const out = String(output ?? "");
  const parts: string[] = [...fingerprints].toSorted();

  // Capture panic location (`file.rs:123`) and assertion snippet (normalized to strip volatile PIDs/addresses).
  const loc = /panicked\s+at\s+([^\r\n]{4,100})/i.exec(out)?.[1]?.trim();
  if (loc) parts.push(`loc:${loc.replace(/\\/g, "/").slice(0, 80)}`);

  const assertLine =
    /(?:assertion\s+`[^`]+`\s+failed|assertion\s+failed|left:\s*[^\r\n]{1,50}|debug\s+[^\r\n]{1,70})/i
      .exec(out)?.[0]
      ?.replace(/\s+/g, " ")
      .trim();
  if (assertLine) parts.push(`assert:${assertLine.slice(0, 70)}`);

  return parts.join("|");
}

/** Extract fix-receipt tokens from a parent thread's assistant messages committed before a child failure. */
export function extractParentFixReceipts(
  messages: ReadonlyArray<{ readonly occurredAt: string; readonly text: string }>,
): ParentFixReceipt[] {
  const receipts: ParentFixReceipt[] = [];
  for (const m of messages) {
    const text = String(m.text ?? "");
    if (!/\b(?:fixed|committed|passed|passing|landed|green)\b/i.test(text)) continue;
    const tokens = new Set<string>();
    // Only extract concrete test/suite/symbol identifiers (snake_case or test names), never file paths or /tmp dirs.
    for (const hit of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+){1,6})`/gi)) {
      const tok = hit[1]!.toLowerCase();
      if (tok.length >= 8 && !GENERIC_EXCLUDE_TOKENS.has(tok)) tokens.add(tok);
    }
    for (const hit of text.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+){2,6})\b/g)) {
      const tok = hit[1]!.toLowerCase();
      if (tok.length >= 10 && !GENERIC_EXCLUDE_TOKENS.has(tok)) tokens.add(tok);
    }
    if (tokens.size > 0) {
      receipts.push({
        occurredAt: m.occurredAt,
        summary: text.replace(/\s+/g, " ").trim().slice(0, 220),
        tokens: [...tokens],
      });
    }
  }
  return receipts;
}

export function createSupervisorRunState(input: {
  readonly threadId: string;
  readonly runId: string | null;
  readonly isDelegate: boolean;
  readonly parentThreadId: string | null;
  readonly promptText?: string;
}): SupervisorRunState {
  return {
    threadId: input.threadId,
    runId: input.runId,
    isDelegate: input.isDelegate,
    parentThreadId: input.parentThreadId,
    scope: parseSupervisorScope(input.promptText ?? ""),
    ownedEditEpoch: 0,
    editedFiles: new Set(),
    failureHits: new Map(),
    recentFailures: [],
    pollCounts: new Map(),
    emittedDedupeKeys: new Set(),
    steerCount: 0,
    lastSteeredAtEpoch: null,
  };
}

function isTempPath(fileName: string): boolean {
  const norm = normalizePath(fileName);
  return (
    norm.includes("/appdata/local/temp/") ||
    norm.startsWith("/tmp/") ||
    norm.includes("/.tmp/") ||
    norm.includes("/temp/opencode/")
  );
}

function findMatchingParentReceipt(
  fingerprints: ReadonlyArray<string>,
  occurredAt: string,
  parentReceipts: ReadonlyArray<ParentFixReceipt>,
  state: SupervisorRunState,
): { receipt: ParentFixReceipt; matchedToken: string } | null {
  const failMs = Date.parse(occurredAt);
  const ownedStems = new Set([
    ...state.scope.ownedPaths.map(fileStem),
    ...[...state.editedFiles].map(fileStem),
  ]);
  const fpTokens = new Set<string>();
  for (const fp of fingerprints) {
    // Only match test/suite/panic fingerprints against parent fix receipts (not generic compiler errors).
    if (!/^(?:rust-test|rust-panic|rust-suite|bun-test|go-test|pytest):/.test(fp)) continue;
    const raw = fp.split(":").slice(1).join(":").toLowerCase();
    // Skip paths/owned stems.
    if (raw.includes("/") || raw.includes("\\")) continue;
    const lastPart = raw.split("::").pop() ?? raw;
    if (lastPart.length >= 8 && !ownedStems.has(lastPart)) fpTokens.add(lastPart);
    // Also match suite prefix like `cow_save` from `cow_save_flushes_automatically...`
    const words = lastPart.split("_").filter((w) => w.length >= 2);
    if (words.length >= 2) {
      const prefix2 = `${words[0]}_${words[1]}`;
      if (prefix2.length >= 8 && !ownedStems.has(prefix2)) fpTokens.add(prefix2);
    }
  }
  if (fpTokens.size === 0) return null;

  for (const r of parentReceipts) {
    const rMs = Date.parse(r.occurredAt);
    if (Number.isFinite(failMs) && Number.isFinite(rMs) && rMs > failMs) continue;
    for (const tok of r.tokens) {
      if (ownedStems.has(tok)) continue;
      if (fpTokens.has(tok)) return { receipt: r, matchedToken: tok };
      for (const ft of fpTokens) {
        if (tok.length >= 10 && ft.length >= 10 && (ft.includes(tok) || tok.includes(ft))) {
          return { receipt: r, matchedToken: tok };
        }
      }
    }
  }
  return null;
}

/** Detect when an agent explicitly confirms a failure is pre-existing on baseline / outside its owned scope. */
const BASELINE_CONFIRMED_RE =
  /\b(?:confirmed:?\s*baseline\s+fails?\s+identically|baseline\s+fails?\s+(?:the\s+same|identically)|pre-existing[,\s]+unrelated\s+to|same\s+pre-existing\s+[^\r\n]{1,40}\s+in\s+unowned)\b/i;

/** Detect when an agent diagnoses a failure as caused by an excluded file / unowned module. */
const BLAME_CONTEXT_RE =
  /\b(?:mishandles?|fails?|bug|broken|issue|error|panick(?:ed|s)|unowned|excluded|do\s+not\s+edit|cannot\s+edit|can't\s+edit|out\s+of\s+scope)\b/i;

function findExcludedBoundaryHit(
  text: string,
  scope: SupervisorScope,
  editedFiles: ReadonlySet<string>,
): string | null {
  if (scope.excludedPaths.length === 0 && scope.excludedStems.length === 0) return null;
  if (!BLAME_CONTEXT_RE.test(text)) return null;
  const editedStems = new Set([...editedFiles].map(fileStem));
  const low = text.toLowerCase();
  for (const p of scope.excludedPaths) {
    if (editedFiles.has(p) || editedStems.has(fileStem(p))) continue;
    const base = p.split("/").pop() ?? p;
    // Only match concrete file names (with extension) or crate names in a clear blame context.
    if (base.includes(".") && base.length >= 6 && low.includes(base)) return p;
  }
  for (const stem of scope.excludedStems) {
    if (editedStems.has(stem)) continue;
    if (
      stem === "classloader" &&
      /\b(?:the\s+loader\s+(?:likely\s+)?fails|mishandles\s+wide-double|loader\s+bug)\b/i.test(text)
    ) {
      return "classloader.rs";
    }
  }
  return null;
}

/** Read-only log/file inspection commands must NEVER be counted as re-executing a failing test. */
const LOG_READ_ONLY_CMD_RE =
  /^\s*(?:grep|rg|ag|sed\s+-n|cat|head|tail|less|more|type|Get-Content|Select-String|awk|cut|wc|jq|git\s+(?:status|diff|log|show|branch))\b/i;

/** Diagnostic narrowing flags (`--nocapture`, `--no-fail-fast`, `--exact`, `--verbose`, `-v`) justify one diagnostic rerun. */
const DIAGNOSTIC_RERUN_FLAG_RE =
  /(?:--nocapture|--no-fail-fast|--exact|--verbose|-vv\b|RUST_BACKTRACE=)/i;

/** Detect shell commands that mutate repo files (e.g. python/node patch scripts, sed -i, git apply, git merge) so shell-based edits advance ownedEditEpoch just like file_change items. */
const SHELL_MUTATE_RE =
  /\b(?:sed\s+-i|git\s+(?:apply|merge|rebase|cherry-pick|checkout\s+--\s|pull)|Set-Content|Out-File|write_text\(|apply_patch|Copy-Item)\b|\b(?:python3?|node|bun)\s+[^\r\n;|&]*(?:del_ranges|patch|edit|rewrite|fix|update|gen)[A-Za-z0-9_.-]*\.(?:py|js|ts|mjs)\b/i;

/**
 * Advance supervision state for one normalized domain event.
 * Returns at most one surgical action (steer or parent escalation) — never fires blindly on healthy iteration.
 */
export function evaluateSupervisorEvent(
  state: SupervisorRunState,
  event: SupervisorEventInput,
  parentReceipts: ReadonlyArray<ParentFixReceipt> = [],
): SupervisorAction | null {
  if (event.type === "init_scope") {
    state.scope = parseSupervisorScope(event.promptText);
    return null;
  }

  if (event.type === "new_turn") {
    // New human/run turn resets in-turn unchanged-frontier stagnation and poll counters.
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
      } else if (typeof event.inputJson === "string" && event.inputJson) {
        try {
          parsed = JSON.parse(event.inputJson) as Record<string, unknown>;
        } catch {}
      }
      if (parsed) {
        action = String(parsed.Action ?? parsed.action ?? "status").toLowerCase();
        target = String(parsed.TaskId ?? parsed.taskId ?? parsed.task_id ?? "list").slice(-24);
      }
      if (
        action === "status" ||
        action === "list" ||
        bare === "task_status" ||
        bare === "taskoutput"
      ) {
        const key = `${bare}:${target}`;
        const prev = state.pollCounts.get(key);
        const count = prev && prev.lastEditEpoch === state.ownedEditEpoch ? prev.count + 1 : 1;
        state.pollCounts.set(key, {
          count,
          lastEditEpoch: state.ownedEditEpoch,
          steered: prev?.steered ?? false,
        });
        if (count >= 2 && !prev?.steered) {
          state.pollCounts.get(key)!.steered = true;
          const dedupeKey = `poll:${key}:${state.ownedEditEpoch}`;
          if (!state.emittedDedupeKeys.has(dedupeKey)) {
            state.emittedDedupeKeys.add(dedupeKey);
            state.steerCount++;
            return {
              kind: "steer_thread",
              reasonCode: "poll_loop",
              dedupeKey,
              evidence: `${key} polled ${count}x without intervening edit`,
              message: `[T3 RunSupervisor] You polled \`${key}\` ${count}x in a row. Stop polling running tasks or subagents: end your turn or work on independent work and let reactive completion wake you automatically.`,
            };
          }
        }
      }
    }
    return null;
  }

  if (event.type === "agent_text") {
    const text = String(event.text ?? "").trim();
    if (!text) return null;

    // 1a. Occurrence #1: Agent explicitly confirmed baseline fails identically / pre-existing unowned failure after completing edits.
    if (state.isDelegate && state.editedFiles.size > 0 && BASELINE_CONFIRMED_RE.test(text)) {
      const key = "baseline_confirmed";
      if (!state.emittedDedupeKeys.has(key)) {
        state.emittedDedupeKeys.add(key);
        state.steerCount++;
        state.lastSteeredAtEpoch = state.ownedEditEpoch;
        return {
          kind: "steer_thread",
          reasonCode: "baseline_confirmed",
          dedupeKey: key,
          evidence: text.slice(0, 180),
          message:
            "[T3 RunSupervisor] You confirmed this failure is pre-existing on the baseline / outside your owned files. Stop stashing or re-debugging the baseline: keep your completed owned edits clean, run only your owned-scope check if not already green, and hand back DONE + the exact baseline blocker to your Lead now.",
        };
      }
    }

    // 1b. Occurrence #1: Agent diagnosis implicates an excluded / DO-NOT-EDIT file while owned edits already exist and a failure was observed.
    if (state.isDelegate && state.editedFiles.size > 0 && state.recentFailures.length > 0) {
      const boundary = findExcludedBoundaryHit(text, state.scope, state.editedFiles);
      if (boundary) {
        const key = `ownership:${boundary}`;
        if (!state.emittedDedupeKeys.has(key)) {
          state.emittedDedupeKeys.add(key);
          state.steerCount++;
          state.lastSteeredAtEpoch = state.ownedEditEpoch;
          return {
            kind: "steer_thread",
            reasonCode: "ownership_boundary",
            dedupeKey: key,
            evidence: `${boundary} implicated after ${state.recentFailures.at(-1)}`,
            message: `[T3 RunSupervisor] Your diagnosis points to excluded/unowned \`${boundary}\` while your owned edits (${state.editedFiles.size} file(s)) are already in place. Run at most one discriminating probe if needed, then preserve your owned diff and hand back the exact \`${boundary}\` blocker to your Lead instead of retrying.`,
          };
        }
      }
    }
    return null;
  }

  // event.type === "command_execution"
  const cmd = String(event.input ?? "").trim();
  const out = String(event.output ?? "");
  if (!cmd) return null;

  // Successful git commit clears failure counters (real progress landed).
  if (
    (event.exitCode === 0 || event.exitCode === null) &&
    !event.outputIndicatesFailure &&
    /\bgit\s+commit\b/i.test(cmd)
  ) {
    state.failureHits.clear();
    state.recentFailures = [];
    return null;
  }

  // Shell-based repo file mutation (e.g. `python del_ranges.py`, `git merge`, `sed -i`) advances ownedEditEpoch.
  if (SHELL_MUTATE_RE.test(cmd) && !/\bgit\s+stash\b/i.test(cmd)) {
    state.ownedEditEpoch++;
  }

  // Never treat pure read-only log/file reads (`grep`, `sed -n`, `cat`, `Get-Content`) as re-executing a failing test.
  if (LOG_READ_ONLY_CMD_RE.test(cmd)) {
    return null;
  }

  const fps = extractFailureFingerprints(cmd, out);
  if (fps.length === 0) return null;

  const frontierKey = extractFailureFrontierKey(out, fps);
  for (const fp of fps) {
    state.recentFailures.push(fp);
    if (state.recentFailures.length > 12) state.recentFailures.shift();
  }

  // 1c. Occurrence #1: Parent already fixed this exact failing test/symbol on trunk before child hit it.
  if (state.isDelegate && parentReceipts.length > 0) {
    const match = findMatchingParentReceipt(fps, event.occurredAt, parentReceipts, state);
    if (match) {
      const key = `parent_fix:${match.matchedToken}`;
      if (!state.emittedDedupeKeys.has(key)) {
        state.emittedDedupeKeys.add(key);
        state.steerCount++;
        state.lastSteeredAtEpoch = state.ownedEditEpoch;
        return {
          kind: "steer_thread",
          reasonCode: "parent_fixed_baseline",
          dedupeKey: key,
          evidence: `matched parent receipt token "${match.matchedToken}"`,
          message: `[T3 RunSupervisor] Your parent thread already fixed \`${match.matchedToken}\` on trunk ("${match.receipt.summary.slice(0, 140)}"); your worktree is on an older base. Stop debugging this stale baseline failure: verify your owned files and hand back your clean diff now.`,
        };
      }
    }
  }

  // 1d. Occurrence #1: A panic/compiler error location itself directly points inside an excluded source file (`panicked at .../classloader.rs:42` or `--> .../classloader.rs:42`).
  if (state.isDelegate && state.editedFiles.size > 0 && state.scope.excludedPaths.length > 0) {
    const errorLocations: string[] = [];
    for (const m of out.matchAll(/(?:panicked\s+at|-->)\s+([^\r\n:]{3,140}):\d+/gi)) {
      errorLocations.push(normalizePath(m[1]!));
    }
    const editedStems = new Set([...state.editedFiles].map(fileStem));
    for (const excl of state.scope.excludedPaths) {
      if (state.editedFiles.has(excl) || editedStems.has(fileStem(excl))) continue;
      const base = excl.split("/").pop() ?? excl;
      if (!base.includes(".") || base.length < 6) continue;
      if (errorLocations.some((loc) => loc.endsWith(base) || loc.includes(excl))) {
        const key = `ownership:${excl}`;
        if (!state.emittedDedupeKeys.has(key)) {
          state.emittedDedupeKeys.add(key);
          state.steerCount++;
          state.lastSteeredAtEpoch = state.ownedEditEpoch;
          return {
            kind: "steer_thread",
            reasonCode: "ownership_boundary",
            dedupeKey: key,
            evidence: `error location directly hit excluded ${excl}`,
            message: `[T3 RunSupervisor] Failure directly hit excluded/unowned \`${excl}\` while your owned edits (${state.editedFiles.size} file(s)) are already made. Do not spin trying to work around \`${excl}\`: preserve your owned diff and hand back the exact blocker to your Lead.`,
          };
        }
      }
    }
  }

  // 2. Occurrence #2: Exact same failure fingerprint + identical frontier with ZERO owned-file edits in between.
  const hasDiagFlag = DIAGNOSTIC_RERUN_FLAG_RE.test(cmd);
  for (const fp of fps) {
    const prev = state.failureHits.get(fp);
    if (!prev) {
      state.failureHits.set(fp, {
        count: 1,
        lastEditEpoch: state.ownedEditEpoch,
        lastFrontierKey: frontierKey,
        lastCmdHadDiagFlag: hasDiagFlag,
        steeredAtCount: null,
        escalated: false,
      });
      continue;
    }

    const noOwnedEdit = prev.lastEditEpoch === state.ownedEditEpoch;
    const sameFrontier = prev.lastFrontierKey === frontierKey;
    if (!noOwnedEdit || !sameFrontier) {
      // Genuine forward iteration (like R10 advancing from array underflow -> constructor assertion after editing owned code):
      // treat this as a fresh failure frontier (count = 1) so a subsequent diagnostic `--nocapture` rerun gets its free pass.
      prev.count = 1;
      prev.lastEditEpoch = state.ownedEditEpoch;
      prev.lastFrontierKey = frontierKey;
      prev.lastCmdHadDiagFlag = hasDiagFlag;
      prev.steeredAtCount = null;
      continue;
    }

    // Switching from a terse run to a diagnostic run (`--nocapture` / `--no-fail-fast`) gets 1 free pass.
    const isFreshDiagSwitch = hasDiagFlag && !prev.lastCmdHadDiagFlag && prev.count === 1;
    prev.count += 1;
    prev.lastEditEpoch = state.ownedEditEpoch;
    prev.lastFrontierKey = frontierKey;
    prev.lastCmdHadDiagFlag = hasDiagFlag;

    if (isFreshDiagSwitch) {
      continue;
    }

    // Occurrence #2 with unchanged inputs & unchanged failure frontier -> surgical steer!
    if (prev.steeredAtCount === null && prev.count >= 2) {
      const key = `stagnant:${fp}`;
      if (!state.emittedDedupeKeys.has(key)) {
        state.emittedDedupeKeys.add(key);
        prev.steeredAtCount = prev.count;
        state.steerCount++;
        state.lastSteeredAtEpoch = state.ownedEditEpoch;
        return {
          kind: "steer_thread",
          reasonCode: "unchanged_frontier",
          dedupeKey: key,
          evidence: `${fp} repeated ${prev.count}x with no owned-file edit and identical failure frontier`,
          message: `[T3 RunSupervisor] Exact same failure \`${fp}\` recurred with no owned-file change and identical error frontier. Either test a genuinely different hypothesis inside your owned scope, or preserve your finished diff and hand back the exact blocker instead of retrying.`,
        };
      }
    }

    // Escalation: if the exact same unchanged failure recurs AFTER we already steered a delegated child, wake the parent!
    if (
      state.isDelegate &&
      state.parentThreadId &&
      prev.steeredAtCount !== null &&
      !prev.escalated &&
      prev.count >= prev.steeredAtCount + 1
    ) {
      prev.escalated = true;
      const key = `escalate:${fp}`;
      if (!state.emittedDedupeKeys.has(key)) {
        state.emittedDedupeKeys.add(key);
        return {
          kind: "escalate_parent",
          reasonCode: "stalled_after_steer",
          dedupeKey: key,
          evidence: `child ${state.threadId} repeated ${fp} after supervisor steer`,
          message: `[T3 RunSupervisor] Delegated child ${state.threadId} is still repeating \`${fp}\` with an unchanged failure frontier after a supervisor steer (${state.editedFiles.size} owned file(s) already modified). Inspect its worktree, harvest completed edits if ready, and cancel/unblock it.`,
        };
      }
    }
  }

  return null;
}

export const SILENT_COMMAND_HANG_MS = 6 * 60 * 1000;

const LONG_QUIET_COMMAND_RE =
  /\b(?:compute\b.*--gpu|run_gpu|train[_-]|cargo\s+(?:build|check|clippy|doc)|pnpm\s+install|npm\s+(?:ci|install)|bun\s+install|vp\s+build|docker\s+build|gradlew|curl\s|wget\s|scp\s|rsync\s|tar\s)\b/i;

export function evaluateSilentCommandHang(
  state: SupervisorRunState,
  cmd: {
    readonly itemId: string;
    readonly input: string;
    readonly silentMs: number;
  },
): SupervisorAction | null {
  if (cmd.silentMs < SILENT_COMMAND_HANG_MS) return null;
  if (LONG_QUIET_COMMAND_RE.test(cmd.input)) return null;
  const key = `silent_cmd:${cmd.itemId}`;
  if (state.emittedDedupeKeys.has(key)) return null;
  state.emittedDedupeKeys.add(key);
  state.steerCount++;
  const mins = Math.floor(cmd.silentMs / 60_000);
  const preview = cmd.input.replace(/\s+/g, " ").trim().slice(0, 140);
  return {
    kind: "steer_thread",
    reasonCode: "silent_command_hang",
    dedupeKey: key,
    evidence: `command ${cmd.itemId} silent for ${mins}m: ${preview}`,
    message: `[T3 RunSupervisor] Your running command has produced zero output for ${mins} minutes (\`${preview}\`). Check if it is hung or stuck in an infinite loop, kill it if wedged, and wrap server or probe binaries in a hard timeout before retrying.`,
  };
}
