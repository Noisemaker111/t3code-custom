// oxlint-disable effecttsgo/node-builtin-import -- uses node:child_process for read-only git status and node:crypto for compact SQLite row IDs
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { fleetEmit } from "../telemetry/FleetEmit.ts";
import {
  extractHumanAskText,
  listOpenThreadAsks,
  type ThreadUnresolvedAsk,
} from "./ThreadAsksStore.ts";

export interface QuickAnswerCard {
  readonly cardId: string;
  readonly threadId: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string;
  readonly snapshotSummary: string;
  readonly createdAt: string;
  readonly promotedAt: string | null;
}

export interface ThreadLiveSnapshot {
  readonly capturedAt: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly workspaceRoot: string | null;
  readonly branch: string | null;
  readonly activeRunStatus: string;
  readonly childThreads: ReadonlyArray<{
    readonly title: string;
    readonly status: string;
    readonly summary: string;
  }>;
  readonly recentErrors: ReadonlyArray<string>;
  readonly openAsks: ReadonlyArray<ThreadUnresolvedAsk>;
  readonly recentMessages: ReadonlyArray<{ readonly role: string; readonly excerpt: string }>;
  readonly gitSummary: string | null;
}

export type PromptRoute = "side_lane" | "main_chat";

export interface PromptRouteResult {
  readonly route: PromptRoute;
  readonly reason: string;
  readonly card?: QuickAnswerCard;
  readonly cards?: ReadonlyArray<QuickAnswerCard>;
}

const DEFAULT_QUICK_ASK_ENDPOINT = "http://127.0.0.1:8319/v1/chat/completions";
const DEFAULT_QUICK_ASK_MODEL = "muse-ember-1.1";
const DEFAULT_ETTIN_ROUTE_URL = "http://127.0.0.1:47842/route-prompt";
const ETTIN_ROUTE_TIMEOUT_MS = 250;

const quickAskUrlConfig = Config.String("T3_QUICK_ASK_URL").pipe(
  Config.withDefault(DEFAULT_QUICK_ASK_ENDPOINT),
);

const ettinRouteUrlConfig = Config.String("T3_ETTIN_ROUTE_URL").pipe(
  Config.withDefault(DEFAULT_ETTIN_ROUTE_URL),
);

class QuickAnswerBackendError extends Schema.TaggedError<QuickAnswerBackendError>()(
  "QuickAnswerBackendError",
  { reason: Schema.String },
) {}

const CREATE_QUICK_ANSWERS_SQL = `
CREATE TABLE IF NOT EXISTS thread_quick_answers (
  card_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  model TEXT NOT NULL,
  snapshot_summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  promoted_at TEXT
)`;

const CREATE_QUICK_ANSWERS_IDX_SQL = `
CREATE INDEX IF NOT EXISTS idx_thread_quick_answers_thread
ON thread_quick_answers (thread_id, created_at)
`;

const ensureQuickAnswersSchema = Effect.fn("QuickAnswerService.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql.unsafe(CREATE_QUICK_ANSWERS_SQL);
  yield* sql.unsafe(CREATE_QUICK_ANSWERS_IDX_SQL);
});

function mapCard(row: Record<string, unknown>): QuickAnswerCard {
  return {
    cardId: String(row.card_id ?? ""),
    threadId: String(row.thread_id ?? ""),
    question: String(row.question ?? ""),
    answer: String(row.answer ?? ""),
    model: String(row.model ?? DEFAULT_QUICK_ASK_MODEL),
    snapshotSummary: String(row.snapshot_summary ?? ""),
    createdAt: String(row.created_at ?? ""),
    promotedAt: row.promoted_at == null ? null : String(row.promoted_at),
  };
}

function clip(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function safeParseRecord(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? "{}")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readGitSummary(cwd: string | null): string | null {
  if (!cwd) return null;
  try {
    const branch = NodeChildProcess.spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
    });
    const status = NodeChildProcess.spawnSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
    });
    const log = NodeChildProcess.spawnSync("git", ["log", "-n", "4", "--oneline"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
    });
    if (branch.status !== 0) return null;
    const dirtyCount = (status.stdout ?? "").split(/\r?\n/).filter(Boolean).length;
    const commits = (log.stdout ?? "").split(/\r?\n/).filter(Boolean).join(" | ");
    return `branch=${(branch.stdout ?? "").trim()} dirty=${dirtyCount} recent=[${commits}]`;
  } catch {
    return null;
  }
}

async function fetchQuickAnswerText(input: {
  readonly fetchImpl: typeof fetch;
  readonly endpoint: string;
  readonly model: string;
  readonly snapshotText: string;
  readonly priorContext: string;
  readonly question: string;
  readonly timeoutMs: number;
}): Promise<string> {
  const res = await input.fetchImpl(input.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer ember-router-local",
    },
    body: JSON.stringify({
      model: input.model,
      temperature: 0.2,
      reasoning_effort: "low",
      max_tokens: 900,
      messages: [
        {
          role: "system",
          content:
            "You are answering a quick side-lane question inside a coding chat without interrupting the main builder. " +
            "Answer in 2 to 4 plain, natural sentences strictly from the live snapshot below. " +
            "Skip file paths, commit hashes, and corporate jargon unless asked. " +
            "If the snapshot does not contain enough evidence to answer, say plainly what is missing; never guess or invent status.",
        },
        {
          role: "user",
          content: `${input.snapshotText}${input.priorContext}\nQuestion: ${input.question.trim()}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(input.timeoutMs),
  });
  if (!res.ok) {
    return Promise.reject(`Quick-answer backend returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    return Promise.reject("Quick-answer backend returned an empty reply");
  }
  return content;
}

async function fetchPromptRouteDecision(input: {
  readonly fetchImpl: typeof fetch;
  readonly endpoint: string;
  readonly model: string;
  readonly snapshotText: string;
  readonly prompt: string;
  readonly timeoutMs: number;
}): Promise<{ readonly route: string; readonly reason: string; readonly answer: string }> {
  const res = await input.fetchImpl(input.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer ember-router-local",
    },
    body: JSON.stringify({
      model: input.model,
      temperature: 0,
      reasoning_effort: "minimal",
      max_tokens: 1024,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You route a new prompt in a coding chat using the live thread snapshot. " +
            'Reply with strict JSON only: {"route":"side_lane"|"main_chat","reason":"short","answer":"2-3 plain sentences ONLY when route is side_lane, else empty string"}. ' +
            "Use side_lane ONLY for a pure status check, progress lookup, or quick explanation answerable strictly from the live snapshot below without doing new work or changing direction. " +
            "Use main_chat for any instruction, correction, complaint, approval, decision, or task requiring code, tools, or investigation. " +
            "If the snapshot does not contain enough evidence, use main_chat. Never guess or invent status.",
        },
        {
          role: "user",
          content: `${input.snapshotText}\n\nNew prompt: ${input.prompt.trim()}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(input.timeoutMs),
  });
  if (!res.ok) {
    return Promise.reject(new Error(`Prompt-route backend returned HTTP ${res.status}`));
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    return Promise.reject(new Error("Prompt-route backend returned an empty reply"));
  }
  const parsed = JSON.parse(content) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    return Promise.reject(new Error("Prompt-route backend returned invalid JSON"));
  }
  const record = parsed as Record<string, unknown>;
  return {
    route: typeof record.route === "string" ? record.route.trim() : "",
    reason: typeof record.reason === "string" ? record.reason.trim() : "",
    answer: typeof record.answer === "string" ? record.answer.trim() : "",
  };
}

/**
 * Local Ettin classifier check. Fail-open by contract: any error, non-2xx,
 * timeout, or malformed payload returns null so routing falls through to the
 * Ember context router below.
 */
async function fetchEttinRouteDecision(input: {
  readonly fetchImpl: typeof fetch;
  readonly endpoint: string;
  readonly prompt: string;
  readonly snapshotText: string;
  readonly timeoutMs: number;
}): Promise<{ readonly loaded: boolean; readonly route: string } | null> {
  const startedMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
  const elapsedMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe()) - startedMs;
  try {
    const res = await input.fetchImpl(input.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: input.prompt, context: input.snapshotText }),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    if (!res.ok) {
      fleetEmit("ettin.route", `status=${res.status} ms=${elapsedMs()}`);
      return null;
    }
    const data = (await res.json()) as unknown;
    if (typeof data !== "object" || data === null) {
      fleetEmit("ettin.route", `badPayload ms=${elapsedMs()}`);
      return null;
    }
    const record = data as Record<string, unknown>;
    const route = typeof record.route === "string" ? record.route.trim() : "";
    fleetEmit("ettin.route", `loaded=${record.loaded === true} route=${route} ms=${elapsedMs()}`);
    return {
      loaded: record.loaded === true,
      route,
    };
  } catch {
    fleetEmit("ettin.route", `error ms=${elapsedMs()}`);
    return null;
  }
}

export const buildLiveThreadSnapshot = Effect.fn("QuickAnswerService.buildLiveThreadSnapshot")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: string,
    opts: { readonly includeGit?: boolean } = {},
  ) {
    const capturedAt = DateTime.formatIso(yield* DateTime.now);
    let threadTitle = "Thread";
    let workspaceRoot: string | null = null;
    let branch: string | null = null;
    let activeRunStatus = "idle";
    const childThreads: Array<{ title: string; status: string; summary: string }> = [];
    const recentErrors: string[] = [];
    const recentMessages: Array<{ role: string; excerpt: string }> = [];

    const threadRows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT t.title, t.payload_json,
                (SELECT p.workspace_root FROM projection_projects p WHERE p.project_id = t.project_id LIMIT 1) AS workspace_root
         FROM orchestration_v2_projection_threads t
         WHERE t.thread_id = ? LIMIT 1`,
        [threadId],
      )
      .pipe(Effect.orElseSucceed(() => [] as Array<Record<string, unknown>>));

    if (threadRows[0]) {
      threadTitle = String(threadRows[0].title ?? "Thread");
      workspaceRoot =
        threadRows[0].workspace_root == null ? null : String(threadRows[0].workspace_root);
      const p = safeParseRecord(threadRows[0].payload_json);
      const workspace =
        typeof p.workspace === "object" && p.workspace !== null
          ? (p.workspace as Record<string, unknown>)
          : null;
      branch =
        typeof p.branch === "string"
          ? p.branch
          : typeof workspace?.branch === "string"
            ? workspace.branch
            : null;
      if (typeof p.worktreePath === "string") workspaceRoot = p.worktreePath;
    }

    const runRows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT status, completed_at FROM orchestration_v2_projection_runs
         WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`,
        [threadId],
      )
      .pipe(Effect.orElseSucceed(() => [] as Array<Record<string, unknown>>));
    if (runRows[0]) {
      activeRunStatus = String(runRows[0].status ?? "idle");
    }

    const subRows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT s.child_thread_id, s.status, s.payload_json, t.title
         FROM orchestration_v2_projection_subagents s
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.child_thread_id
         WHERE s.thread_id = ?
         ORDER BY s.updated_at DESC LIMIT 8`,
        [threadId],
      )
      .pipe(Effect.orElseSucceed(() => [] as Array<Record<string, unknown>>));

    for (const r of subRows) {
      const sp = safeParseRecord(r.payload_json);
      const summary = clip(String(sp.summary ?? sp.latestTerminalSummary ?? ""), 240);
      childThreads.push({
        title: String(r.title ?? r.child_thread_id ?? "Worker"),
        status: String(r.status ?? "unknown"),
        summary,
      });
    }

    const itemRows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT type, status, payload_json FROM orchestration_v2_projection_turn_items
         WHERE thread_id = ? AND status = 'failed'
         ORDER BY updated_at DESC LIMIT 5`,
        [threadId],
      )
      .pipe(Effect.orElseSucceed(() => [] as Array<Record<string, unknown>>));

    for (const r of itemRows) {
      const p = safeParseRecord(r.payload_json);
      const desc = clip(String(p.error ?? p.output ?? p.input ?? r.type ?? ""), 220);
      if (desc) recentErrors.push(desc);
    }

    const msgRows = yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT role, payload_json FROM orchestration_v2_projection_messages
         WHERE thread_id = ?
         ORDER BY created_at DESC LIMIT 6`,
        [threadId],
      )
      .pipe(Effect.orElseSucceed(() => [] as Array<Record<string, unknown>>));

    for (const m of [...msgRows].reverse()) {
      const p = safeParseRecord(m.payload_json);
      const text = String(p.text ?? "").trim();
      if (text) {
        recentMessages.push({
          role: String(m.role ?? "user"),
          excerpt: clip(extractHumanAskText(text), 320),
        });
      }
    }

    const openAsks = yield* listOpenThreadAsks(sql, threadId).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadUnresolvedAsk>),
    );
    const gitSummary = opts.includeGit === false ? null : readGitSummary(workspaceRoot);

    return {
      capturedAt,
      threadId,
      threadTitle,
      workspaceRoot,
      branch,
      activeRunStatus,
      childThreads,
      recentErrors,
      openAsks,
      recentMessages,
      gitSummary,
    } satisfies ThreadLiveSnapshot;
  },
);

function formatSnapshotForPrompt(snapshot: ThreadLiveSnapshot): string {
  const lines: string[] = [
    `Snapshot captured: ${snapshot.capturedAt}`,
    `Thread: ${snapshot.threadTitle} | Main run status: ${snapshot.activeRunStatus}`,
  ];
  if (snapshot.gitSummary) lines.push(`Git: ${snapshot.gitSummary}`);
  if (snapshot.openAsks.length) {
    lines.push("Open asks from user:");
    for (const a of snapshot.openAsks.slice(-8)) {
      lines.push(`- ${clip(a.sourceQuote, 220)}`);
    }
  }
  if (snapshot.childThreads.length) {
    lines.push("Subagent workers:");
    for (const c of snapshot.childThreads) {
      lines.push(`- ${c.title} [${c.status}]${c.summary ? `: ${c.summary}` : ""}`);
    }
  }
  if (snapshot.recentErrors.length) {
    lines.push("Recent failed commands/errors:");
    for (const e of snapshot.recentErrors) lines.push(`- ${e}`);
  }
  if (snapshot.recentMessages.length) {
    lines.push("Recent thread messages:");
    for (const m of snapshot.recentMessages) lines.push(`- [${m.role}] ${m.excerpt}`);
  }
  return lines.join("\n");
}

/**
 * Compact pipe-delimited summary matching Ettin's side-lane classifier training
 * format (`run_status=... | workers=... | open_asks=... | errors=... | git=... | last_assistant=...`).
 */
function formatSnapshotForEttin(snapshot: ThreadLiveSnapshot): string {
  const parts: string[] = [`run_status=${snapshot.activeRunStatus}`];
  if (snapshot.childThreads.length) {
    const running = snapshot.childThreads.filter((c) =>
      /run|work|active|progress/i.test(c.status),
    ).length;
    parts.push(
      running > 0
        ? `workers=${running} running`
        : `workers=${snapshot.childThreads.length} completed`,
    );
  }
  if (snapshot.openAsks.length) {
    parts.push(`open_asks=${snapshot.openAsks.length}`);
  }
  if (snapshot.recentErrors.length) {
    parts.push(
      `errors=${clip(snapshot.recentErrors[snapshot.recentErrors.length - 1] ?? "", 140)}`,
    );
  }
  if (snapshot.gitSummary) {
    parts.push(`git=${clip(snapshot.gitSummary, 100)}`);
  }
  const lastAssistant = [...snapshot.recentMessages].reverse().find((m) => m.role === "assistant");
  if (lastAssistant) {
    parts.push(`last_assistant=${clip(lastAssistant.excerpt.replace(/\s+/g, " "), 220)}`);
  }
  return parts.join(" | ");
}

export const listQuickAnswers = Effect.fn("QuickAnswerService.list")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  yield* ensureQuickAnswersSchema(sql);
  const rows = yield* sql.unsafe<Record<string, unknown>>(
    `SELECT card_id, thread_id, question, answer, model, snapshot_summary, created_at, promoted_at
     FROM thread_quick_answers
     WHERE thread_id = ?
     ORDER BY created_at ASC`,
    [threadId],
  );
  return rows.map(mapCard);
});

export const dismissQuickAnswer = Effect.fn("QuickAnswerService.dismiss")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  cardId: string,
) {
  yield* ensureQuickAnswersSchema(sql);
  yield* sql.unsafe(`DELETE FROM thread_quick_answers WHERE thread_id = ? AND card_id = ?`, [
    threadId,
    cardId,
  ]);
  return yield* listQuickAnswers(sql, threadId);
});

export const markQuickAnswerPromoted = Effect.fn("QuickAnswerService.markPromoted")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  cardId: string,
) {
  yield* ensureQuickAnswersSchema(sql);
  const promotedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql.unsafe(
    `UPDATE thread_quick_answers SET promoted_at = ? WHERE thread_id = ? AND card_id = ?`,
    [promotedAt, threadId, cardId],
  );
  return yield* listQuickAnswers(sql, threadId);
});

export interface QuickAnswerRunnerOptions {
  readonly endpoint?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly ettinRouteUrl?: string;
  readonly ettinFetchImpl?: typeof fetch;
}

/**
 * Constrained one-shot Ember answer strictly over the read-only live snapshot.
 * Zero tools, zero shell, zero memory injection, zero mutation of main thread messages.
 */
export const askQuickAnswer = Effect.fn("QuickAnswerService.ask")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly question: string;
    readonly priorCardId?: string | null;
  },
  opts: QuickAnswerRunnerOptions = {},
) {
  yield* ensureQuickAnswersSchema(sql);
  const snapshot = yield* buildLiveThreadSnapshot(sql, input.threadId);
  const snapshotText = formatSnapshotForPrompt(snapshot);
  const endpoint =
    opts.endpoint ??
    (yield* quickAskUrlConfig.pipe(Effect.orElseSucceed(() => DEFAULT_QUICK_ASK_ENDPOINT)));
  const model = opts.model ?? DEFAULT_QUICK_ASK_MODEL;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let priorContext = "";
  if (input.priorCardId) {
    const priorRows = yield* sql.unsafe<Record<string, unknown>>(
      `SELECT question, answer FROM thread_quick_answers WHERE thread_id = ? AND card_id = ? LIMIT 1`,
      [input.threadId, input.priorCardId],
    );
    if (priorRows[0]) {
      priorContext = `\nPrevious quick-answer exchange:\nUser: ${String(priorRows[0].question ?? "")}\nAnswer: ${String(priorRows[0].answer ?? "")}\n`;
    }
  }

  const answer = yield* Effect.tryPromise({
    try: () =>
      fetchQuickAnswerText({
        fetchImpl,
        endpoint,
        model,
        snapshotText,
        priorContext,
        question: input.question,
        timeoutMs: opts.timeoutMs ?? 12_000,
      }),
    catch: (err) =>
      new QuickAnswerBackendError({
        reason: err instanceof Error ? err.message : String(err),
      }),
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(
        `Couldn't reach the quick-answer model right now (${err.reason}). Current thread state: ${snapshot.activeRunStatus}` +
          (snapshot.childThreads.length
            ? ` (${snapshot.childThreads.map((c) => `${c.title}: ${c.status}`).join(", ")})`
            : "") +
          ".",
      ),
    ),
  );

  const cardId = `qa_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const snapshotSummary = clip(snapshotText, 600);

  yield* sql.unsafe(
    `INSERT INTO thread_quick_answers
      (card_id, thread_id, question, answer, model, snapshot_summary, created_at, promoted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    [cardId, input.threadId, input.question.trim(), answer, model, snapshotSummary, createdAt],
  );

  return {
    cardId,
    threadId: input.threadId,
    question: input.question.trim(),
    answer,
    model,
    snapshotSummary,
    createdAt,
    promotedAt: null,
  } satisfies QuickAnswerCard;
});

/**
 * Ettin (`POST /route-prompt`, 250ms) is checked FIRST over the live snapshot:
 * confident main_chat returns with zero Ember calls, confident side_lane goes
 * through askQuickAnswer. Anything else falls back to ONE Ember router call.
 */
export const routePromptWithContext = Effect.fn("QuickAnswerService.routePromptWithContext")(
  function* (
    sql: SqlClient.SqlClient,
    input: { readonly threadId: string; readonly prompt: string },
    opts: QuickAnswerRunnerOptions = {},
  ) {
    const prompt = input.prompt.trim();
    if (!prompt) {
      return { route: "main_chat", reason: "empty-prompt" } satisfies PromptRouteResult;
    }

    yield* ensureQuickAnswersSchema(sql);
    // Keep routing sub-20ms: skip synchronous git spawns before the 7ms Ettin classifier.
    const fastSnapshot = yield* buildLiveThreadSnapshot(sql, input.threadId, { includeGit: false });
    const ettinContext = formatSnapshotForEttin(fastSnapshot);

    const ettinRouteUrl =
      opts.ettinRouteUrl ??
      (yield* ettinRouteUrlConfig.pipe(Effect.orElseSucceed(() => DEFAULT_ETTIN_ROUTE_URL)));
    const ettinDecision = ettinRouteUrl.trim()
      ? yield* Effect.promise(() =>
          fetchEttinRouteDecision({
            fetchImpl: opts.ettinFetchImpl ?? opts.fetchImpl ?? fetch,
            endpoint: ettinRouteUrl,
            prompt,
            snapshotText: ettinContext,
            timeoutMs: ETTIN_ROUTE_TIMEOUT_MS,
          }),
        )
      : null;

    if (ettinDecision?.loaded === true && ettinDecision.route === "main_chat") {
      return { route: "main_chat", reason: "ettin-local" } satisfies PromptRouteResult;
    }

    // Decouple routing from answer generation: return immediately (~15ms) so the UI
    // clears the composer and calls /quick-ask asynchronously instead of timing out into main_chat
    // whenever Ember/Vertex is busy or retrying 429s.
    if (ettinDecision?.loaded === true && ettinDecision.route === "side_lane") {
      return {
        route: "side_lane",
        reason: "ettin-local",
      } satisfies PromptRouteResult;
    }

    const snapshot: ThreadLiveSnapshot = {
      ...fastSnapshot,
      gitSummary: readGitSummary(fastSnapshot.workspaceRoot),
    };
    const snapshotText = formatSnapshotForPrompt(snapshot);

    const endpoint =
      opts.endpoint ??
      (yield* quickAskUrlConfig.pipe(Effect.orElseSucceed(() => DEFAULT_QUICK_ASK_ENDPOINT)));
    const model = opts.model ?? DEFAULT_QUICK_ASK_MODEL;
    const fetchImpl = opts.fetchImpl ?? fetch;

    const decision = yield* Effect.tryPromise({
      try: () =>
        fetchPromptRouteDecision({
          fetchImpl,
          endpoint,
          model,
          snapshotText,
          prompt,
          timeoutMs: opts.timeoutMs ?? 2500,
        }),
      catch: (err) =>
        new QuickAnswerBackendError({
          reason: err instanceof Error ? err.message : String(err),
        }),
    }).pipe(
      Effect.catch((err) =>
        Effect.succeed({
          route: "main_chat",
          reason: `route-failed-open:${err.reason}`,
          answer: "",
        }),
      ),
    );

    if (decision.route !== "side_lane" || !decision.answer) {
      return {
        route: "main_chat",
        reason:
          decision.route === "side_lane"
            ? "empty-side-lane-answer"
            : decision.reason || "main-chat",
      } satisfies PromptRouteResult;
    }

    const cardId = `qa_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const snapshotSummary = clip(snapshotText, 600);

    yield* sql.unsafe(
      `INSERT INTO thread_quick_answers
        (card_id, thread_id, question, answer, model, snapshot_summary, created_at, promoted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      [cardId, input.threadId, prompt, decision.answer, model, snapshotSummary, createdAt],
    );

    const card: QuickAnswerCard = {
      cardId,
      threadId: input.threadId,
      question: prompt,
      answer: decision.answer,
      model,
      snapshotSummary,
      createdAt,
      promotedAt: null,
    };
    const cards = yield* listQuickAnswers(sql, input.threadId);

    return {
      route: "side_lane",
      reason: decision.reason || "status-only",
      card,
      cards,
    } satisfies PromptRouteResult;
  },
);
