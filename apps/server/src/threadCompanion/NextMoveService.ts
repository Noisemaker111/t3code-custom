import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fleetEmit } from "../telemetry/FleetEmit.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const DEFAULT_ETTIN_BASE_URL = "http://127.0.0.1:47842";

const VALID_NEXT_MOVE_ACTIONS = [
  "accept",
  "edit",
  "cancel_confirm",
  "dismiss",
  "free_text",
] as const;

export type NextMoveFeedbackAction = (typeof VALID_NEXT_MOVE_ACTIONS)[number];

export interface NextMoveFacts {
  readonly bgWorkRunning: boolean;
  readonly lastExitCode: number | null;
  readonly checkPassed: boolean | null;
  readonly failStreak: number;
  readonly openIncidents: number;
  readonly unverifiedClaim: boolean;
}

export interface NextMoveRequest {
  readonly threadId: string;
  readonly runId: string;
  readonly project?: string;
  readonly lastAssistantText: string;
  readonly facts: NextMoveFacts;
}

/** What the conversation needs next, as Ettin's writer tagged an option. */
const NEXT_MOVE_KINDS = ["CORRECTION", "VERIFICATION", "CONTINUITY", "RISK"] as const;
export type NextMoveKind = (typeof NEXT_MOVE_KINDS)[number];

export interface NextMoveOption {
  readonly id: string;
  readonly slot: number;
  readonly text: string;
  readonly kind?: NextMoveKind;
}

export interface NextMoveQuestion {
  readonly id: string;
  readonly label: string;
  readonly text: string;
  readonly options: ReadonlyArray<NextMoveOption>;
}

export interface NextMoveResponse {
  readonly ok: boolean;
  readonly show: boolean;
  readonly impressionId: string;
  readonly modelVersion: string;
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly questions?: ReadonlyArray<NextMoveQuestion>;
  /** Ettin is still writing this turn's bar; ask again shortly. */
  readonly pending?: boolean;
  readonly need?: NextMoveKind;
  readonly error?: string;
}

function readKind(raw: unknown): NextMoveKind | undefined {
  return typeof raw === "string" && (NEXT_MOVE_KINDS as readonly string[]).includes(raw)
    ? (raw as NextMoveKind)
    : undefined;
}

export interface NextMoveFeedbackRequest {
  readonly impressionId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly action: NextMoveFeedbackAction;
  readonly selectedId?: string;
  readonly selectedSlot?: number;
  readonly editedText?: string;
  readonly sentText?: string;
  readonly latencyMs?: number;
}

export interface NextMoveProxyOptions {
  readonly ettinUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

function resolveEttinBaseUrl(explicit?: string): string {
  const fromEnv =
    typeof process !== "undefined" && typeof process.env?.ETTIN_URL === "string"
      ? process.env.ETTIN_URL
      : "";
  return (explicit?.trim() || fromEnv.trim() || DEFAULT_ETTIN_BASE_URL).replace(/\/+$/, "");
}

function sanitizeFacts(raw: unknown): NextMoveFacts {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    bgWorkRunning: Boolean(obj.bgWorkRunning),
    lastExitCode:
      typeof obj.lastExitCode === "number" && Number.isFinite(obj.lastExitCode)
        ? Math.trunc(obj.lastExitCode)
        : null,
    checkPassed: typeof obj.checkPassed === "boolean" ? obj.checkPassed : null,
    failStreak:
      typeof obj.failStreak === "number" && Number.isFinite(obj.failStreak)
        ? Math.max(0, Math.floor(obj.failStreak))
        : 0,
    openIncidents:
      typeof obj.openIncidents === "number" && Number.isFinite(obj.openIncidents)
        ? Math.max(0, Math.floor(obj.openIncidents))
        : 0,
    unverifiedClaim: Boolean(obj.unverifiedClaim),
  };
}

function sanitizeOptions(raw: unknown): ReadonlyArray<NextMoveOption> {
  if (!Array.isArray(raw)) return [];
  // Strictly preserve Ettin's blind-shuffled array order; never sort or rank.
  const out: Array<NextMoveOption> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!id || !text) continue;
    const slot =
      typeof obj.slot === "number" && Number.isFinite(obj.slot) ? Math.trunc(obj.slot) : i;
    const kind = readKind(obj.kind);
    out.push(kind ? { id, slot, text, kind } : { id, slot, text });
  }
  return out;
}

function sanitizeQuestions(raw: unknown): ReadonlyArray<NextMoveQuestion> {
  if (!Array.isArray(raw)) return [];
  const out: Array<NextMoveQuestion> = [];
  for (let i = 0; i < raw.length && out.length < 4; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    const options = sanitizeOptions(obj.options);
    if (!id || !label || !text || options.length === 0) continue;
    if (out.some((q) => q.id === id)) continue;
    out.push({ id, label, text, options });
  }
  return out;
}

const ABSTAIN_RESPONSE: NextMoveResponse = {
  ok: true,
  show: false,
  impressionId: "",
  modelVersion: "",
  options: [],
  questions: [],
};

export function fetchNextMoveFromEttin(
  body: Record<string, unknown> | null,
  options?: NextMoveProxyOptions,
): Effect.Effect<{ readonly status: number; readonly data: NextMoveResponse }> {
  const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
  const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
  if (!threadId || !runId) {
    return Effect.succeed({
      status: 400,
      data: { ...ABSTAIN_RESPONSE, ok: false, error: "threadId and runId are required" },
    });
  }

  const project =
    typeof body?.project === "string" && body.project.trim().length > 0
      ? body.project.trim()
      : undefined;
  const lastAssistantText =
    typeof body?.lastAssistantText === "string" ? body.lastAssistantText : "";

  const payload: NextMoveRequest = {
    threadId,
    runId,
    ...(project !== undefined ? { project } : {}),
    lastAssistantText,
    facts: sanitizeFacts(body?.facts),
  };

  const base = resolveEttinBaseUrl(options?.ettinUrl);
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 2500;

  return Effect.tryPromise({
    try: async () => {
      const startedMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const elapsedMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe()) - startedMs;
      const res = await fetchFn(`${base}/next-move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encodeJson(payload),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
      if (!res.ok) {
        fleetEmit("ettin.nextmove", `status=${res.status} ms=${elapsedMs()}`);
        // If Ettin hasn't shipped /next-move yet or is busy, abstain cleanly instead of fabricating filler.
        return {
          status: res.status === 404 ? 200 : res.status,
          data:
            res.status === 404
              ? ABSTAIN_RESPONSE
              : { ...ABSTAIN_RESPONSE, ok: false, error: `HTTP ${res.status}` },
        };
      }
      const parsed = (await res.json()) as Record<string, unknown>;
      const opts = sanitizeOptions(parsed.options);
      const questions = sanitizeQuestions(parsed.questions);
      const show = Boolean(parsed.show) && (opts.length > 0 || questions.length > 0);
      const impressionId = typeof parsed.impressionId === "string" ? parsed.impressionId : "";
      const modelVersion = typeof parsed.modelVersion === "string" ? parsed.modelVersion : "";
      if (!show) {
        fleetEmit("ettin.nextmove", `abstain pending=${parsed.pending === true} ms=${elapsedMs()}`);
        return {
          status: 200,
          data: {
            ok: true,
            show: false,
            impressionId,
            modelVersion,
            options: [],
            questions: [],
            ...(parsed.pending === true ? { pending: true } : {}),
          },
        };
      }
      const need = readKind(parsed.need);
      fleetEmit(
        "ettin.nextmove",
        `show need=${need ?? "-"} options=${opts.length} questions=${questions.length} ms=${elapsedMs()}`,
      );
      return {
        status: 200,
        data: {
          ok: true,
          show: true,
          impressionId,
          modelVersion,
          options: opts,
          questions,
          ...(need ? { need } : {}),
        },
      };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        status: 502,
        data: { ...ABSTAIN_RESPONSE, ok: false, error },
      }),
    ),
  );
}

export function postNextMoveFeedbackToEttin(
  body: Record<string, unknown> | null,
  options?: NextMoveProxyOptions,
): Effect.Effect<{
  readonly status: number;
  readonly data: { readonly ok: boolean; readonly error?: string };
}> {
  const impressionId = typeof body?.impressionId === "string" ? body.impressionId.trim() : "";
  const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
  const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
  const action = typeof body?.action === "string" ? body.action.trim() : "";
  if (!impressionId || !threadId || !runId) {
    return Effect.succeed({
      status: 400,
      data: { ok: false, error: "impressionId, threadId, and runId are required" },
    });
  }
  if (!(VALID_NEXT_MOVE_ACTIONS as readonly string[]).includes(action)) {
    return Effect.succeed({
      status: 400,
      data: {
        ok: false,
        error: `Invalid action. Expected one of: ${VALID_NEXT_MOVE_ACTIONS.join(", ")}`,
      },
    });
  }

  const payload: NextMoveFeedbackRequest = {
    impressionId,
    threadId,
    runId,
    action: action as NextMoveFeedbackAction,
    ...(typeof body?.selectedId === "string" ? { selectedId: body.selectedId } : {}),
    ...(typeof body?.selectedSlot === "number" && Number.isFinite(body.selectedSlot)
      ? { selectedSlot: Math.trunc(body.selectedSlot) }
      : {}),
    ...(typeof body?.editedText === "string" ? { editedText: body.editedText } : {}),
    ...(typeof body?.sentText === "string" ? { sentText: body.sentText } : {}),
    ...(typeof body?.latencyMs === "number" && Number.isFinite(body.latencyMs)
      ? { latencyMs: Math.max(0, Math.round(body.latencyMs)) }
      : {}),
  };

  const base = resolveEttinBaseUrl(options?.ettinUrl);
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 2500;

  return Effect.tryPromise({
    try: async () => {
      const startedMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const elapsedMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe()) - startedMs;
      const res = await fetchFn(`${base}/next-move/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encodeJson(payload),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
      fleetEmit(
        "ettin.nextmoveFeedback",
        `action=${payload.action} status=${res.status} ms=${elapsedMs()}`,
      );
      if (!res.ok) {
        return {
          status: res.status,
          data: { ok: false, error: `HTTP ${res.status}` },
        };
      }
      return { status: 200, data: { ok: true } };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        status: 502,
        data: { ok: false, error },
      }),
    ),
  );
}

export function postNextMoveMessageToEttin(
  body: Record<string, unknown> | null,
  options?: NextMoveProxyOptions,
): Effect.Effect<{
  readonly status: number;
  readonly data: { readonly ok: boolean; readonly error?: string };
}> {
  const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
  const sentText = typeof body?.sentText === "string" ? body.sentText.trim() : "";
  if (!threadId || !sentText) {
    return Effect.succeed({
      status: 400,
      data: { ok: false, error: "threadId and sentText are required" },
    });
  }
  const source =
    typeof body?.source === "string" && body.source.trim().length > 0
      ? body.source.trim()
      : "jon_typed";
  const payload = {
    threadId,
    sentText,
    source,
    ...(typeof body?.project === "string" && body.project.trim().length > 0
      ? { project: body.project.trim() }
      : {}),
  };
  const base = resolveEttinBaseUrl(options?.ettinUrl);
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 2500;

  return Effect.tryPromise({
    try: async () => {
      const startedMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const elapsedMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe()) - startedMs;
      const res = await fetchFn(`${base}/next-move/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encodeJson(payload),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
      fleetEmit("ettin.nextmoveMessage", `status=${res.status} ms=${elapsedMs()}`);
      if (!res.ok) {
        return { status: res.status, data: { ok: false, error: `HTTP ${res.status}` } };
      }
      return { status: 200, data: { ok: true } };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        status: 502,
        data: { ok: false, error },
      }),
    ),
  );
}
