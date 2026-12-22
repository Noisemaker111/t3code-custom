// oxlint-disable effecttsgo/node-builtin-import -- synchronous fail-open handoff helpers run outside Effect context
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";

import { DEFAULT_LOCAL_EMBER_MODEL, DEFAULT_LOCAL_EMBER_URL } from "./projectAsk.ts";

const MEMORY_PASS_MAX_FILES = 25;
const MEMORY_PASS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const GIT_DELTA_BUDGET_MS = 180;
const DEFAULT_ETTIN_LEARN_URL = "http://127.0.0.1:47842/rulings/learn";
const ETTIN_LEARN_TIMEOUT_MS = 1_200;
const ETTIN_LEARN_MAX_ITEMS = 6;
const ETTIN_LEARN_MAX_TRIGGERS = 7;
const VERIFIED_COMMAND_PATTERN =
  /(\btest\b|\bcheck\b|\btypecheck\b|\blint\b|\bbuild\b|\bdoor\b|\bpytest\b|\bcargo\s+(?:test|check|build)\b|\bgo\s+(?:test|build)\b|\bgit\s+(?:commit|push|ls-remote)\b|\bverify\b|\bbun\s+run\b|\bvp\s+(?:test|run|check|build)\b|\bnpm\s+(?:test|run)\b|\bpnpm\s+(?:test|run)\b)/i;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "you",
  "your",
  "can",
  "will",
  "just",
  "into",
  "onto",
  "about",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "why",
  "all",
  "any",
  "our",
  "out",
  "use",
  "using",
  "used",
  "make",
  "get",
  "set",
  "run",
  "fix",
  "add",
  "new",
  "old",
  "now",
  "also",
  "then",
  "than",
  "them",
  "they",
  "their",
  "there",
  "here",
  "need",
  "needs",
  "should",
  "would",
  "could",
  "does",
  "did",
  "done",
  "still",
  "please",
  "let",
  "want",
  "like",
  "some",
  "more",
  "only",
  "very",
  "same",
  "its",
  "one",
  "two",
  "thread",
  "file",
  "files",
  "code",
  "test",
  "tests",
  "work",
  "task",
  "change",
  "changes",
  "update",
]);

export interface HandoffTimelineMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface FailedCommandEntry {
  readonly cmd: string;
  readonly errorLine: string;
}

export interface VerifiedReceiptEntry {
  readonly cmd: string;
  readonly summary: string;
}

export interface ColdCompactRuling {
  readonly id: string;
  readonly date: string;
  readonly scope: string;
  readonly text: string;
}

export interface GitDeltaSnapshot {
  readonly branch: string | null;
  readonly head: string | null;
  readonly dirty: number;
  readonly commitsSinceLastRun: ReadonlyArray<string>;
}

export interface ColdCompactHandoffInput {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly usedTokens: number;
  readonly idleMinutes: number;
  readonly reason: "cold-cache" | "quota-handoff";
  readonly messages: ReadonlyArray<HandoffTimelineMessage>;
  readonly projectTitle?: string | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly lastCompletedAt?: string | null | undefined;
  readonly failedCommands?: ReadonlyArray<FailedCommandEntry> | undefined;
  readonly modifiedFiles?: ReadonlyArray<string> | undefined;
  readonly verifiedReceipts?: ReadonlyArray<VerifiedReceiptEntry> | undefined;
  readonly runningJobs?: ReadonlyArray<string> | undefined;
  readonly rulings?: ReadonlyArray<ColdCompactRuling> | undefined;
  readonly gitDelta?: GitDeltaSnapshot | null | undefined;
  readonly archiveDir?: string | undefined;
  readonly emberUrl?: string | undefined;
  readonly model?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ColdCompactHandoffResult {
  readonly packet: string;
  readonly archivePath: string | null;
  readonly mode: "ember" | "deterministic";
  readonly summary: string | null;
}

export interface MemoryPassRecord {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly writtenAt: string;
  readonly reason: "cold-cache" | "quota-handoff" | "settled";
  readonly humanAsks: ReadonlyArray<string>;
  readonly failedCommands: ReadonlyArray<FailedCommandEntry>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly verifiedReceipts: ReadonlyArray<VerifiedReceiptEntry>;
  readonly openWork: ReadonlyArray<string>;
  readonly gitDelta?: GitDeltaSnapshot | null | undefined;
  readonly summary?: string | null | undefined;
  readonly archivePath?: string | null | undefined;
}

export interface EttinLearningItem {
  readonly kind: "learning";
  readonly project: string;
  readonly threadId: string;
  readonly text: string;
  readonly triggers: ReadonlyArray<string>;
  readonly survivesCompaction: boolean;
}

export interface PostMemoryPassToEttinOptions {
  readonly url?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

interface HandoffArtifactTurnItem {
  readonly type: string;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly exitCode?: number | undefined;
  readonly fileName?: string | undefined;
  readonly changes?: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly toolName?: string | null | undefined;
}

interface HandoffArtifactSubagent {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
}

interface HandoffArtifactPendingTask {
  readonly kind: string;
  readonly taskId: string;
  readonly description?: string | undefined;
  readonly command?: string | undefined;
}

/** Empirical prompt-cache TTL windows (minutes) before a send pays a cold-cache rewrite. */
export function resolvePromptCacheTtlMinutes(providerRaw: string): number {
  const normalized = providerRaw.toLowerCase();
  if (/claude|anthropic/.test(normalized)) return 55;
  if (/codex|gpt-/.test(normalized)) return 55;
  if (/muse|ember|vertex/.test(normalized)) return 55;
  if (/antigravity|gemini/.test(normalized)) return 15;
  return 15;
}

function defaultArchiveDir(): string {
  return NodePath.join(NodeOS.homedir(), ".t3", "userdata", "compactions");
}

function defaultMemoryPassDir(): string {
  return NodePath.join(defaultArchiveDir(), "memory-pass");
}

function safeIdSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "unknown";
}

function slugifyProject(projectTitle: string): string {
  return (
    projectTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "default"
  );
}

function singleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 3)}...` : collapsed;
}

function isActiveStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isHumanAuthoredMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^\[T3 Code:/i.test(trimmed)) return false;
  if (/^<CONTEXT_HANDOFF>/i.test(trimmed)) return false;
  if (/^<PRIOR_THREAD_FINDINGS>/i.test(trimmed)) return false;
  if (/^\[CONTEXT_HANDOFF\b/i.test(trimmed)) return false;
  if (/^\[Delegated\b/i.test(trimmed)) return false;
  if (/^Delegated tasks?\s/i.test(trimmed)) return false;
  if (/^The thread you launched,/i.test(trimmed)) return false;
  if (/^Background command\s/i.test(trimmed)) return false;
  if (/^<SYSTEM_MESSAGE>/i.test(trimmed)) return false;
  if (/^\/compact$/i.test(trimmed)) return false;
  return true;
}

export function extractHumanMessages(
  messages: ReadonlyArray<HandoffTimelineMessage>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const trimmed = message.text.trim();
    if (!isHumanAuthoredMessage(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function pickOutputLine(output: unknown, preferError: boolean): string {
  if (output === undefined || output === null) return "";
  let raw: string;
  if (typeof output === "string") {
    raw = output;
  } else if (typeof output === "object") {
    const obj = output as Record<string, unknown>;
    if (typeof obj.error === "string") raw = obj.error;
    else if (typeof obj.message === "string") raw = obj.message;
    else {
      try {
        raw = JSON.stringify(output);
      } catch {
        raw = String(output);
      }
    }
  } else {
    raw = String(output);
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  if (preferError) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (/error|fail|exception|traceback|not found|denied|cannot/i.test(line)) {
        return singleLine(line, 240);
      }
    }
  }
  return singleLine(lines.at(-1)!, preferError ? 240 : 200);
}

export function extractThreadHandoffArtifacts(input: {
  readonly turnItems: ReadonlyArray<HandoffArtifactTurnItem>;
  readonly subagents?: ReadonlyArray<HandoffArtifactSubagent> | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<HandoffArtifactPendingTask> | undefined;
}): {
  readonly failedCommands: ReadonlyArray<FailedCommandEntry>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly verifiedReceipts: ReadonlyArray<VerifiedReceiptEntry>;
  readonly runningJobs: ReadonlyArray<string>;
} {
  const failedCommands: Array<FailedCommandEntry> = [];
  const failedSeen = new Set<string>();
  const modifiedFiles: Array<string> = [];
  const fileSeen = new Set<string>();
  const verifiedReceipts: Array<VerifiedReceiptEntry> = [];
  const receiptByCmd = new Map<string, VerifiedReceiptEntry>();
  const runningJobs: Array<string> = [];
  const jobSeen = new Set<string>();

  const pushFile = (filePath: string | undefined) => {
    const trimmed = filePath?.trim();
    if (!trimmed || fileSeen.has(trimmed)) return;
    fileSeen.add(trimmed);
    modifiedFiles.push(trimmed);
  };
  const pushJob = (label: string) => {
    const normalized = singleLine(label, 200);
    if (!normalized || jobSeen.has(normalized)) return;
    jobSeen.add(normalized);
    runningJobs.push(normalized);
  };

  for (const item of input.turnItems) {
    if (item.type === "file_change") {
      pushFile(item.fileName);
      if (item.changes) {
        for (const change of item.changes) pushFile(change.path);
      }
      continue;
    }
    if (item.type === "command_execution") {
      const cmd = typeof item.input === "string" ? singleLine(item.input, 240) : "";
      if (!cmd) continue;
      if (isActiveStatus(item.status)) {
        pushJob(`command (${item.status}): ${cmd}`);
        continue;
      }
      const failed =
        item.status === "failed" ||
        (item.exitCode !== undefined && item.exitCode !== 0) ||
        item.outputIndicatesFailure === true;
      if (failed) {
        const errorLine =
          pickOutputLine(item.output, true) ||
          (item.exitCode !== undefined ? `exit code ${item.exitCode}` : item.status);
        const key = `${cmd}\0${errorLine}`;
        if (!failedSeen.has(key)) {
          failedSeen.add(key);
          failedCommands.push({ cmd, errorLine });
        }
        continue;
      }
      if (
        item.status === "completed" &&
        (item.exitCode === undefined || item.exitCode === 0) &&
        VERIFIED_COMMAND_PATTERN.test(cmd)
      ) {
        const summary = pickOutputLine(item.output, false) || "exit 0";
        receiptByCmd.set(cmd, { cmd, summary });
      }
      continue;
    }
    if (item.type === "dynamic_tool") {
      const toolLabel = item.toolName?.trim() || "dynamic_tool";
      if (isActiveStatus(item.status)) {
        pushJob(`tool (${item.status}): ${toolLabel}`);
        continue;
      }
      if (item.status === "failed") {
        const errorLine = pickOutputLine(item.output, true) || "failed";
        const key = `${toolLabel}\0${errorLine}`;
        if (!failedSeen.has(key)) {
          failedSeen.add(key);
          failedCommands.push({ cmd: toolLabel, errorLine });
        }
      }
    }
  }

  for (const receipt of receiptByCmd.values()) {
    verifiedReceipts.push(receipt);
  }
  for (const subagent of input.subagents ?? []) {
    if (!isActiveStatus(subagent.status)) continue;
    pushJob(`subagent (${subagent.status}): ${subagent.title?.trim() || subagent.id}`);
  }
  for (const task of input.pendingBackgroundTasks ?? []) {
    pushJob(`${task.kind}: ${task.description ?? task.command ?? task.taskId}`);
  }

  return {
    failedCommands: failedCommands.slice(-15),
    modifiedFiles: modifiedFiles.slice(0, 50),
    verifiedReceipts: verifiedReceipts.slice(-15),
    runningJobs: runningJobs.slice(0, 20),
  };
}

function resolveRulingsDbCandidates(dbPath?: string): ReadonlyArray<string> {
  if (dbPath !== undefined && dbPath.trim().length > 0) return [dbPath.trim()];
  const envPath = process.env.ETTIN_RULINGS_DB?.trim();
  if (envPath) return [envPath];
  const candidates: Array<string> = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(NodePath.join(process.env.LOCALAPPDATA, "Ettin", "rulings.sqlite"));
  }
  candidates.push(NodePath.join(NodeOS.homedir(), ".local", "share", "ettin", "rulings.sqlite"));
  return candidates;
}

/** Fail-open reader for active standing rulings marked `survives_compaction=1`. */
export function loadCompactionRulings(
  projectTitle?: string | null,
  dbPath?: string,
): ReadonlyArray<ColdCompactRuling> {
  try {
    const target = resolveRulingsDbCandidates(dbPath).find((candidate) =>
      NodeFS.existsSync(candidate),
    );
    if (!target) return [];
    const db = new NodeSqlite.DatabaseSync(target, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, date, scope, text
           FROM rulings
           WHERE status = 'active' AND survives_compaction = 1
           ORDER BY CASE WHEN lower(scope) = 'global' THEN 1 ELSE 0 END ASC, date DESC, id ASC`,
        )
        .all();
      const projRaw = projectTitle?.trim().toLowerCase() ?? "";
      const projSlug = projRaw ? slugifyProject(projRaw) : "";
      const out: Array<ColdCompactRuling> = [];
      for (const row of rows) {
        const id = String(row["id"] ?? "").trim();
        const date = String(row["date"] ?? "").trim();
        const scope = String(row["scope"] ?? "").trim();
        const text = String(row["text"] ?? "").trim();
        if (!id || !text) continue;
        const scopeLower = scope.toLowerCase();
        const matchesScope =
          scopeLower === "global" ||
          (projRaw.length > 0 &&
            (scopeLower === projRaw || slugifyProject(scopeLower) === projSlug));
        if (!matchesScope) continue;
        out.push({ id, date, scope, text });
      }
      return out;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Fast (<200ms) fail-open git delta probe for branch, HEAD, dirty count, and recent commits. */
export function probeGitDelta(
  cwd: string | null | undefined,
  lastCompletedAt?: string | null,
): GitDeltaSnapshot | null {
  if (!cwd || !NodeFS.existsSync(cwd)) return null;
  const deadline = performance.now() + GIT_DELTA_BUDGET_MS;
  try {
    const statusOut = NodeChildProcess.execFileSync(
      "git",
      ["status", "--porcelain=v2", "--branch"],
      {
        cwd,
        encoding: "utf8",
        timeout: Math.floor(Math.max(20, deadline - performance.now())),
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let branch: string | null = null;
    let head: string | null = null;
    let dirty = 0;
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        head = oid && oid !== "(initial)" ? oid.slice(0, 10) : null;
      } else if (line.startsWith("# branch.head ")) {
        const name = line.slice("# branch.head ".length).trim();
        branch = name && name !== "(detached)" ? name : null;
      } else if (!line.startsWith("#")) {
        dirty += 1;
      }
    }
    const commitsSinceLastRun: Array<string> = [];
    const remainingMs = deadline - performance.now();
    if (lastCompletedAt && Number.isFinite(Date.parse(lastCompletedAt)) && remainingMs >= 25) {
      try {
        const logOut = NodeChildProcess.execFileSync(
          "git",
          ["log", "--oneline", "-n", "10", `--since=${lastCompletedAt}`],
          {
            cwd,
            encoding: "utf8",
            timeout: Math.floor(Math.max(20, remainingMs)),
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
          },
        );
        for (const line of logOut.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) commitsSinceLastRun.push(trimmed);
        }
      } catch {
        // Keep status snapshot when log probe times out or repo has no commits yet.
      }
    }
    return { branch, head, dirty, commitsSinceLastRun };
  } catch {
    return null;
  }
}

function writeRawArchive(input: ColdCompactHandoffInput): string | null {
  try {
    const dir = input.archiveDir ?? defaultArchiveDir();
    NodeFS.mkdirSync(dir, { recursive: true });
    const safeId = safeIdSegment(input.threadId);
    const stamp = DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-");
    const filePath = NodePath.join(dir, `${safeId}-handoff-${stamp}.md`);
    const body = [
      `# Raw Handoff Archive: ${input.threadTitle} (${input.threadId})`,
      `Reason: ${input.reason} | Prior context: ~${Math.round(input.usedTokens / 1000)}k tok | Idle: ${Math.round(input.idleMinutes)}m`,
      "",
      ...input.messages.map((m, idx) => `## #item-${idx + 1} [${m.role}]\n\n${m.text}\n`),
    ].join("\n");
    NodeFS.writeFileSync(filePath, body, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

function maskForSummary(messages: ReadonlyArray<HandoffTimelineMessage>): string {
  return messages
    .map((m, idx) => {
      const trimmed = m.text.trim();
      const body =
        trimmed.length > 1400
          ? `${trimmed.slice(0, 900)}\n...[masked ${trimmed.length - 1200} chars; full text in archive #item-${idx + 1}]...\n${trimmed.slice(-300)}`
          : trimmed;
      return `[#item-${idx + 1} ${m.role}]\n${body}`;
    })
    .join("\n\n");
}

function renderTailTurns(messages: ReadonlyArray<HandoffTimelineMessage>, count = 4): string {
  return messages
    .slice(-count)
    .map((m) => {
      const text = m.text.trim();
      const clipped = text.length > 1200 ? `${text.slice(0, 1200)}...[truncated]` : text;
      return `- [${m.role}]: ${clipped}`;
    })
    .join("\n");
}

export function verifyColdCompactMustKeep(
  input: ColdCompactHandoffInput,
  packet: string,
): { readonly ok: boolean; readonly missing: ReadonlyArray<string> } {
  const missing: Array<string> = [];
  for (const ask of extractHumanMessages(input.messages)) {
    if (!packet.includes(ask)) {
      missing.push(`human-ask: ${singleLine(ask, 80)}`);
    }
  }
  for (const ruling of input.rulings ?? []) {
    if (!packet.includes(ruling.id) || !packet.includes(ruling.text)) {
      missing.push(`ruling: ${ruling.id}`);
    }
  }
  for (const failed of input.failedCommands ?? []) {
    if (
      !packet.includes(failed.cmd) ||
      (failed.errorLine.length > 0 && !packet.includes(failed.errorLine))
    ) {
      missing.push(`failed-command: ${failed.cmd}`);
    }
  }
  for (const file of input.modifiedFiles ?? []) {
    if (!packet.includes(file)) {
      missing.push(`modified-file: ${file}`);
    }
  }
  for (const receipt of input.verifiedReceipts ?? []) {
    if (
      !packet.includes(receipt.cmd) ||
      (receipt.summary.length > 0 && !packet.includes(receipt.summary))
    ) {
      missing.push(`verified-receipt: ${receipt.cmd}`);
    }
  }
  for (const job of input.runningJobs ?? []) {
    if (!packet.includes(job)) {
      missing.push(`running-job: ${job}`);
    }
  }
  for (const commit of input.gitDelta?.commitsSinceLastRun ?? []) {
    if (!packet.includes(commit)) {
      missing.push(`git-commit: ${commit}`);
    }
  }
  return { ok: missing.length === 0, missing };
}

export async function buildColdCompactHandoff(
  input: ColdCompactHandoffInput,
): Promise<ColdCompactHandoffResult> {
  const archivePath = input.messages.length > 0 ? writeRawArchive(input) : null;
  const tailTurns = renderTailTurns(input.messages, 4);
  const olderMessages = input.messages.slice(0, Math.max(0, input.messages.length - 4));

  let summary: string | null = null;
  if (olderMessages.length > 0) {
    const url = input.emberUrl ?? process.env.T3_LOCAL_EMBER_URL ?? DEFAULT_LOCAL_EMBER_URL;
    const model = input.model ?? DEFAULT_LOCAL_EMBER_MODEL;
    const fetchFn = input.fetchImpl ?? fetch;
    const masked = maskForSummary(olderMessages).slice(-14_000);
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 1800,
          messages: [
            {
              role: "system",
              content:
                "Compress the prior thread slice into a crisp, zero-hallucination anchored handoff (<=220 words) with 4 short sections: Goal, Verified State & Files, User Decisions/Constraints, and Open/Dead-Ends. Keep exact paths, commands, and verbatim user rules; invent nothing.",
            },
            {
              role: "user",
              content: `Thread: ${input.threadTitle}\n\n${masked}`,
            },
          ],
        }),
      });
      if (response.ok) {
        const payload = (await response.json()) as {
          choices?: ReadonlyArray<{ message?: { content?: string | null } }>;
        };
        const content = String(payload.choices?.[0]?.message?.content ?? "").trim();
        if (content) summary = content;
      }
    } catch {
      summary = null;
    }
  }

  const header =
    input.reason === "quota-handoff"
      ? `[CONTEXT_HANDOFF from "${input.threadTitle}" (${input.threadId}): auto-compacted and routed to a healthy provider because the prior provider hit quota/429]`
      : `[CONTEXT_HANDOFF for "${input.threadTitle}": auto-compacted on cold wake (${Math.round(input.usedTokens / 1000)}k tok, ${Math.round(input.idleMinutes)}m idle) to preserve state without a cold-cache rewrite]`;

  const humanAsks = extractHumanMessages(input.messages);
  const rulings = input.rulings ?? [];
  const section1Lines = [
    ...humanAsks.map((ask) => `- [human]: ${ask}`),
    ...rulings.map((r) => `- [${r.id} | ${r.date} | ${r.scope}] ${r.text}`),
  ];

  const failedCommands = input.failedCommands ?? [];
  const section2Lines = failedCommands.map((f) => `- \`${f.cmd}\` -> ${f.errorLine}`);

  const modifiedFiles = input.modifiedFiles ?? [];
  const verifiedReceipts = input.verifiedReceipts ?? [];
  const section3Lines = [
    ...modifiedFiles.map((file) => `- File: ${file}`),
    ...verifiedReceipts.map((r) => `- Verified: \`${r.cmd}\` (${r.summary})`),
    ...(archivePath ? [`- Full raw transcript archive (reversible): ${archivePath}`] : []),
  ];

  const runningJobs = input.runningJobs ?? [];
  const section4Lines = runningJobs.map((job) => `- ${job}`);

  const section5Lines = input.gitDelta
    ? [
        `- Branch: ${input.gitDelta.branch ?? "(detached)"} | HEAD: ${input.gitDelta.head ?? "(none)"} | Dirty: ${input.gitDelta.dirty}`,
        ...input.gitDelta.commitsSinceLastRun.map((commit) => `- Commit: ${commit}`),
      ]
    : ["- (git delta unavailable)"];

  const section6Parts: Array<string> = [];
  if (summary) {
    section6Parts.push(`### Anchored Summary\n${summary}`);
  } else {
    section6Parts.push("Mode: deterministic (Ember summary unavailable or skipped)");
  }
  if (tailTurns) {
    section6Parts.push(`### Most Recent Turns (verbatim)\n${tailTurns}`);
  }

  const sections = [
    header,
    `## 1. Jon's Exact Words & Standing Rulings\n${section1Lines.length > 0 ? section1Lines.join("\n") : "- (none captured)"}`,
    `## 2. What Was Tried & Failed (Dead-End Ledger)\n${section2Lines.length > 0 ? section2Lines.join("\n") : "- (none recorded)"}`,
    `## 3. Verified Outcomes, Modified Files & Refs\n${section3Lines.length > 0 ? section3Lines.join("\n") : "- (none recorded)"}`,
    `## 4. Open Work & Running Jobs\n${section4Lines.length > 0 ? section4Lines.join("\n") : "- (none active)"}`,
    `## 5. What Changed Since Last Run\n${section5Lines.join("\n")}`,
    `## 6. Anchored Summary & Most Recent Turns\n${section6Parts.join("\n\n")}`,
  ];

  return {
    packet: `<CONTEXT_HANDOFF>\n${sections.join("\n\n")}\n</CONTEXT_HANDOFF>`,
    archivePath,
    mode: summary ? "ember" : "deterministic",
    summary,
  };
}

function tokenizeForOverlap(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9]+/g);
  if (!matches) return tokens;
  for (const token of matches) {
    if (token.length < 3 || STOPWORDS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

function memoryPassRecordText(record: MemoryPassRecord): string {
  return [
    record.threadTitle,
    ...record.humanAsks,
    ...record.modifiedFiles,
    ...record.failedCommands.map((f) => f.cmd),
    ...record.verifiedReceipts.map((r) => r.cmd),
    ...record.openWork,
    record.summary ?? "",
  ].join("\n");
}

function fileBasename(filePath: string): string {
  const normalized = filePath.trim().replaceAll("\\", "/");
  return NodePath.posix.basename(normalized);
}

export function buildEttinLearnings(input: MemoryPassRecord): ReadonlyArray<EttinLearningItem> {
  const project = input.projectTitle.trim() || "global";
  const threadId = input.threadId.trim();
  if (!threadId) return [];

  const triggers: Array<string> = [];
  const triggerSeen = new Set<string>();
  const pushTrigger = (value: string) => {
    const cleaned = singleLine(value, 120);
    if (!cleaned || triggerSeen.has(cleaned)) return;
    triggerSeen.add(cleaned);
    triggers.push(cleaned);
  };
  pushTrigger(input.threadTitle);
  const topBasenames: Array<string> = [];
  for (const file of input.modifiedFiles) {
    const base = fileBasename(file);
    if (!base || topBasenames.includes(base)) continue;
    topBasenames.push(base);
    pushTrigger(base);
    if (triggers.length >= ETTIN_LEARN_MAX_TRIGGERS) break;
  }

  const texts: Array<string> = [];
  const textSeen = new Set<string>();
  const pushText = (raw: string) => {
    const text = singleLine(raw, 320);
    if (!text || textSeen.has(text)) return;
    textSeen.add(text);
    texts.push(text);
  };

  for (const failed of input.failedCommands.slice(-3)) {
    const cmd = singleLine(failed.cmd, 120);
    const err = singleLine(failed.errorLine, 160);
    if (!cmd) continue;
    pushText(
      err
        ? `Dead end (${input.reason}): \`${cmd}\` -> ${err}`
        : `Dead end (${input.reason}): \`${cmd}\` failed`,
    );
  }

  if (input.verifiedReceipts.length > 0) {
    const summary = input.verifiedReceipts
      .slice(-3)
      .map((r) => `\`${singleLine(r.cmd, 80)}\` (${singleLine(r.summary, 80)})`)
      .join("; ");
    pushText(`Verified (${input.reason}): ${summary}`);
  }

  if (input.summary && input.summary.trim().length > 0) {
    pushText(`Summary (${input.reason}): ${singleLine(input.summary, 280)}`);
  }

  if (input.openWork.length > 0) {
    const open = input.openWork
      .slice(0, 3)
      .map((item) => singleLine(item, 90))
      .join("; ");
    pushText(`Open work (${input.reason}): ${open}`);
  }

  if (texts.length === 0 && topBasenames.length > 0) {
    const askTail = input.humanAsks.length > 0 ? `: ${singleLine(input.humanAsks[0]!, 140)}` : "";
    pushText(`Modified (${input.reason}): ${topBasenames.slice(0, 5).join(", ")}${askTail}`);
  } else if (texts.length === 0 && input.humanAsks.length > 0) {
    pushText(`Outcome (${input.reason}): ${singleLine(input.humanAsks[0]!, 240)}`);
  }

  return texts.slice(0, ETTIN_LEARN_MAX_ITEMS).map((text) => ({
    kind: "learning" as const,
    project,
    threadId,
    text,
    triggers,
    survivesCompaction: true,
  }));
}

export async function postMemoryPassToEttin(
  input: MemoryPassRecord,
  opts?: PostMemoryPassToEttinOptions,
): Promise<boolean> {
  const rawOptUrl = opts?.url?.trim();
  const rawEnvUrl = process.env.ETTIN_LEARN_URL?.trim();
  const configuredUrl = rawOptUrl || rawEnvUrl;
  if (configuredUrl?.toLowerCase() === "off") return false;
  const inTestEnv = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  if (inTestEnv && !configuredUrl && !opts?.fetchImpl) return false;

  const items = buildEttinLearnings(input);
  if (items.length === 0) return false;

  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return false;

  const url = configuredUrl || DEFAULT_ETTIN_LEARN_URL;
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? ETTIN_LEARN_TIMEOUT_MS),
      body: JSON.stringify({ items }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function writeMemoryPass(
  record: MemoryPassRecord,
  options?: {
    readonly memoryPassDir?: string | undefined;
    readonly ettin?: PostMemoryPassToEttinOptions | false | undefined;
  },
): string | null {
  if (options?.ettin !== false) {
    void postMemoryPassToEttin(record, options?.ettin);
  }
  let tmpPath: string | null = null;
  try {
    const baseDir = options?.memoryPassDir ?? defaultMemoryPassDir();
    const projectDir = NodePath.join(baseDir, slugifyProject(record.projectTitle));
    NodeFS.mkdirSync(projectDir, { recursive: true });
    const filePath = NodePath.join(projectDir, `${safeIdSegment(record.threadId)}.json`);
    tmpPath = `${filePath}.tmp-${process.pid}-${process.hrtime.bigint()}`;
    NodeFS.writeFileSync(tmpPath, JSON.stringify(record, null, 2), "utf8");
    NodeFS.renameSync(tmpPath, filePath);
    return filePath;
  } catch {
    if (tmpPath) {
      try {
        NodeFS.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures in fail-open persistence.
      }
    }
    return null;
  }
}

export function findRelatedMemoryPasses(
  projectTitle: string,
  promptText: string,
  options?: {
    readonly memoryPassDir?: string | undefined;
    readonly excludeThreadId?: string | undefined;
    readonly nowMs?: number | undefined;
    readonly maxResults?: number | undefined;
  },
): ReadonlyArray<MemoryPassRecord> {
  try {
    const queryTokens = tokenizeForOverlap(promptText);
    if (queryTokens.size < 3) return [];
    const baseDir = options?.memoryPassDir ?? defaultMemoryPassDir();
    const projectDir = NodePath.join(baseDir, slugifyProject(projectTitle));
    if (!NodeFS.existsSync(projectDir)) return [];
    const nowMs = options?.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
    const maxResults = options?.maxResults ?? 2;

    const files = NodeFS.readdirSync(projectDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const fullPath = NodePath.join(projectDir, name);
        try {
          return { fullPath, mtimeMs: NodeFS.statSync(fullPath).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { fullPath: string; mtimeMs: number } => entry !== null)
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MEMORY_PASS_MAX_FILES);

    const scored: Array<{
      readonly record: MemoryPassRecord;
      readonly overlapRatio: number;
      readonly sharedCount: number;
      readonly writtenAtMs: number;
    }> = [];

    for (const file of files) {
      let record: MemoryPassRecord;
      try {
        record = JSON.parse(NodeFS.readFileSync(file.fullPath, "utf8")) as MemoryPassRecord;
      } catch {
        continue;
      }
      if (
        !record ||
        typeof record.threadId !== "string" ||
        typeof record.threadTitle !== "string"
      ) {
        continue;
      }
      const writtenAtMs = Date.parse(record.writtenAt);
      if (!Number.isFinite(writtenAtMs) || nowMs - writtenAtMs > MEMORY_PASS_MAX_AGE_MS) continue;
      if (options?.excludeThreadId && record.threadId === options.excludeThreadId) continue;
      if (promptText.includes(record.threadId)) continue;

      const candTokens = tokenizeForOverlap(memoryPassRecordText(record));
      if (candTokens.size < 3) continue;
      let sharedCount = 0;
      for (const token of queryTokens) {
        if (candTokens.has(token)) sharedCount += 1;
      }
      if (sharedCount < 3) continue;
      const overlapRatio = sharedCount / Math.min(queryTokens.size, candTokens.size);
      if (overlapRatio < 0.25) continue;
      scored.push({ record, overlapRatio, sharedCount, writtenAtMs });
    }

    return scored
      .toSorted(
        (a, b) =>
          b.overlapRatio - a.overlapRatio ||
          b.sharedCount - a.sharedCount ||
          b.writtenAtMs - a.writtenAtMs,
      )
      .slice(0, maxResults)
      .map((entry) => entry.record);
  } catch {
    return [];
  }
}

export function formatPriorThreadFindings(matches: ReadonlyArray<MemoryPassRecord>): string {
  if (matches.length === 0) return "";
  const blocks = matches.map((match) => {
    const lines = [
      `### Prior thread: "${match.threadTitle}" (${match.threadId}) [${match.reason}, ${match.writtenAt}]`,
    ];
    if (match.failedCommands.length > 0) {
      lines.push(
        `Tried & failed:\n${match.failedCommands.map((f) => `- \`${f.cmd}\` -> ${f.errorLine}`).join("\n")}`,
      );
    }
    if (match.verifiedReceipts.length > 0) {
      lines.push(
        `Verified:\n${match.verifiedReceipts.map((r) => `- \`${r.cmd}\` (${r.summary})`).join("\n")}`,
      );
    }
    if (match.modifiedFiles.length > 0) {
      lines.push(`Modified files: ${match.modifiedFiles.join(", ")}`);
    }
    if (match.openWork.length > 0) {
      lines.push(`Open work:\n${match.openWork.map((item) => `- ${item}`).join("\n")}`);
    }
    if (match.summary) {
      lines.push(`Summary: ${match.summary}`);
    }
    if (match.archivePath) {
      lines.push(`Archive: ${match.archivePath}`);
    }
    return lines.join("\n");
  });
  return `<PRIOR_THREAD_FINDINGS>\nRelated prior thread work in this project (do not repeat dead ends):\n\n${blocks.join("\n\n")}\n</PRIOR_THREAD_FINDINGS>`;
}
