import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

export type NextMoveFeedbackAction = "accept" | "edit" | "cancel_confirm" | "dismiss" | "free_text";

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

const NEXT_MOVE_KINDS = ["CORRECTION", "VERIFICATION", "CONTINUITY", "RISK"] as const;
export type NextMoveKind = (typeof NEXT_MOVE_KINDS)[number];

export interface NextMoveOption {
  readonly id: string;
  readonly slot: number;
  readonly text: string;
  /** What the conversation needs next, as Ettin's writer tagged this option. */
  readonly kind?: NextMoveKind;
}

export interface NextMoveQuestion {
  readonly id: string;
  readonly label: string;
  readonly text: string;
  readonly options: ReadonlyArray<NextMoveOption>;
}

export interface NextMoveQuestionAnswer {
  readonly optionId?: string;
  readonly optionText?: string;
  readonly customText?: string;
}

export interface NextMoveResponse {
  readonly ok: boolean;
  readonly show: boolean;
  readonly impressionId: string;
  readonly modelVersion: string;
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly questions: ReadonlyArray<NextMoveQuestion>;
  /** Ettin is still writing this turn's bar; ask again shortly. */
  readonly pending?: boolean;
  readonly need?: NextMoveKind;
  readonly error?: string;
}

export interface NextMoveFeedbackPayload {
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

export interface MinimalRunLike {
  readonly id: string;
  readonly status: string;
}

export interface MinimalMessageLike {
  readonly role: string;
  readonly text?: string | null;
  readonly runId?: string | null;
}

export interface MinimalTurnItemLike {
  readonly type: string;
  readonly status?: string;
  readonly runId?: string | null;
  readonly input?: string;
  readonly exitCode?: number;
  readonly outputIndicatesFailure?: boolean;
}

const CHECK_COMMAND_RE =
  /\b(test|tests|pytest|vitest|cargo\s+test|cargo\s+check|vp\s+check|vp\s+lint|typecheck|tsc|lint|build|check)\b/i;

const UNVERIFIED_CLAIM_RE =
  /\b(should work|likely works|probably fixed|appears to be fixed|looks fixed|haven't run|didn't run|not tested|untested|without running)\b/i;

const ABSTAIN_RESPONSE: NextMoveResponse = {
  ok: true,
  show: false,
  impressionId: "",
  modelVersion: "",
  options: [],
  questions: [],
};

async function nextMoveFetch<T>(pathname: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(pathname);
  const headers = new Headers({ "content-type": "application/json" });

  let credentials: RequestCredentials = "include";
  if (typeof window !== "undefined" && window.desktopBridge !== undefined) {
    const token = await readDesktopPrimaryBearerToken().catch(() => null);
    if (token) {
      headers.set("authorization", `Bearer ${token}`);
      credentials = "omit";
    }
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    credentials,
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export function extractNextMoveFacts(input: {
  readonly runId: string;
  readonly runs: ReadonlyArray<MinimalRunLike>;
  readonly messages: ReadonlyArray<MinimalMessageLike>;
  readonly turnItems: ReadonlyArray<MinimalTurnItemLike>;
  readonly bgWorkRunning: boolean;
  readonly openIncidents?: number;
}): { readonly lastAssistantText: string; readonly facts: NextMoveFacts } {
  const lastAssistantMsg =
    input.messages.findLast(
      (message) => message.role === "assistant" && message.runId === input.runId && message.text,
    ) ?? input.messages.findLast((message) => message.role === "assistant" && message.text);
  // Match Ettin's state_tail (last 500 chars) so long replies send the actual ending, not the top.
  const trimmedAssistant = (lastAssistantMsg?.text ?? "").trim();
  const lastAssistantText =
    trimmedAssistant.length > 500 ? trimmedAssistant.slice(-500) : trimmedAssistant;

  const runCommands = input.turnItems.filter(
    (item) => item.type === "command_execution" && item.runId === input.runId,
  );
  const commands =
    runCommands.length > 0
      ? runCommands
      : input.turnItems.filter((item) => item.type === "command_execution");

  let lastExitCode: number | null = null;
  let checkPassed: boolean | null = null;
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const cmd = commands[i];
    if (!cmd) continue;
    const exitCode = typeof cmd.exitCode === "number" ? cmd.exitCode : null;
    if (lastExitCode === null && exitCode !== null) {
      lastExitCode = exitCode;
    }
    if (checkPassed === null && typeof cmd.input === "string" && CHECK_COMMAND_RE.test(cmd.input)) {
      if (exitCode !== null) {
        checkPassed = exitCode === 0 && !cmd.outputIndicatesFailure;
      } else if (cmd.status === "failed" || cmd.outputIndicatesFailure) {
        checkPassed = false;
      } else if (cmd.status === "completed") {
        checkPassed = true;
      }
    }
    if (lastExitCode !== null && checkPassed !== null) break;
  }

  let failStreak = 0;
  for (let i = input.runs.length - 1; i >= 0; i -= 1) {
    const run = input.runs[i];
    if (!run) continue;
    if (run.status === "failed") {
      failStreak += 1;
    } else if (run.status === "completed") {
      break;
    }
  }
  if (failStreak === 0) {
    for (let i = commands.length - 1; i >= 0; i -= 1) {
      const cmd = commands[i];
      if (!cmd) continue;
      const failed =
        (typeof cmd.exitCode === "number" && cmd.exitCode !== 0) ||
        cmd.status === "failed" ||
        cmd.outputIndicatesFailure === true;
      if (failed) {
        failStreak += 1;
      } else if (cmd.status === "completed" || cmd.exitCode === 0) {
        break;
      }
    }
  }

  const unverifiedClaim =
    lastAssistantText.length > 0 &&
    UNVERIFIED_CLAIM_RE.test(lastAssistantText) &&
    checkPassed !== true;

  return {
    lastAssistantText,
    facts: {
      bgWorkRunning: input.bgWorkRunning,
      lastExitCode,
      checkPassed,
      failStreak,
      openIncidents: input.openIncidents ?? 0,
      unverifiedClaim,
    },
  };
}

function normalizeOptions(rawOptions: unknown): Array<NextMoveOption> {
  if (!Array.isArray(rawOptions)) return [];
  // Strictly preserve Ettin's received option order verbatim; never sort or rank.
  const options: Array<NextMoveOption> = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const raw = rawOptions[i];
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<NextMoveOption>;
    if (typeof item.id !== "string" || typeof item.text !== "string") continue;
    const id = item.id.trim();
    const text = item.text.trim();
    if (!id || !text) continue;
    const slot =
      typeof item.slot === "number" && Number.isFinite(item.slot) ? Math.trunc(item.slot) : i;
    const kind = NEXT_MOVE_KINDS.find((k) => k === item.kind);
    options.push(kind ? { id, slot, text, kind } : { id, slot, text });
  }
  return options;
}

function normalizeQuestions(rawQuestions: unknown): Array<NextMoveQuestion> {
  if (!Array.isArray(rawQuestions)) return [];
  const questions: Array<NextMoveQuestion> = [];
  for (let i = 0; i < rawQuestions.length && questions.length < 4; i += 1) {
    const raw = rawQuestions[i];
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<NextMoveQuestion>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const text = typeof item.text === "string" ? item.text.trim() : "";
    const options = normalizeOptions(item.options);
    if (!id || !label || !text || options.length === 0) continue;
    if (questions.some((q) => q.id === id)) continue;
    questions.push({ id, label, text, options });
  }
  return questions;
}

const BARE_ANSWER_RE =
  /^(yes|no|yep|nope|yeah|nah|sure|ok|okay|skip|wait|hold|later|cancel|keep|remove|stop|go|fine|both|neither)\b/i;

function isBareAnswer(answer: string): boolean {
  const words = answer.trim().split(/\s+/).filter(Boolean);
  return words.length <= 2 || (BARE_ANSWER_RE.test(answer) && words.length <= 3);
}

/** Combine selected/typed question answers with free text so a bare "yes" is never ambiguous. */
export function resolveQuestionAnswerText(answer: NextMoveQuestionAnswer | undefined): string {
  if (!answer) return "";
  const custom = answer.customText?.trim() ?? "";
  if (custom.length > 0) return custom;
  return answer.optionText?.trim() ?? "";
}

export function getAnsweredQuestionIds(
  questions: ReadonlyArray<NextMoveQuestion>,
  answers: Readonly<Record<string, NextMoveQuestionAnswer>>,
): string[] {
  const ids: string[] = [];
  for (const question of questions) {
    if (resolveQuestionAnswerText(answers[question.id]).length > 0) {
      ids.push(question.id);
    }
  }
  return ids;
}

export function formatNextMoveAnswersMessage(
  questions: ReadonlyArray<NextMoveQuestion>,
  answers: Readonly<Record<string, NextMoveQuestionAnswer>>,
  freeText: string,
): string {
  const lines: string[] = [];
  for (const question of questions) {
    const value = resolveQuestionAnswerText(answers[question.id]);
    if (!value) continue;
    if (isBareAnswer(value) && question.text.trim().length > 0) {
      lines.push(`${question.label} (${question.text}): ${value}`);
    } else {
      lines.push(`${question.label}: ${value}`);
    }
  }
  if (lines.length === 0) return freeText;
  const answerBlock = lines.length >= 2 ? lines.map((line) => `- ${line}`).join("\n") : lines[0]!;
  const trimmedFree = freeText.trim();
  if (trimmedFree.length === 0) return answerBlock;
  return `${answerBlock}\n\n${trimmedFree}`;
}

export function normalizeNextMoveResponse(
  data: Partial<NextMoveResponse> | null | undefined,
): NextMoveResponse {
  if (!data || !data.ok) return ABSTAIN_RESPONSE;
  // An abstained decision keeps its id: what Jon sends next still trains Ettin.
  const hiddenDecision: NextMoveResponse = {
    ...ABSTAIN_RESPONSE,
    impressionId: typeof data.impressionId === "string" ? data.impressionId : "",
    modelVersion: typeof data.modelVersion === "string" ? data.modelVersion : "",
  };
  if (data.pending === true) return { ...hiddenDecision, pending: true };
  if (!data.show) return hiddenDecision;
  const options = normalizeOptions(data.options);
  const questions = normalizeQuestions(data.questions);
  if (options.length === 0 && questions.length === 0) return hiddenDecision;
  return {
    ok: true,
    show: true,
    impressionId: typeof data.impressionId === "string" ? data.impressionId : "",
    modelVersion: typeof data.modelVersion === "string" ? data.modelVersion : "",
    options,
    questions,
    ...(NEXT_MOVE_KINDS.some((k) => k === data.need) ? { need: data.need } : {}),
  };
}

export async function fetchNextMove(
  payload: NextMoveRequest,
  signal?: AbortSignal,
): Promise<NextMoveResponse> {
  try {
    const data = await nextMoveFetch<Partial<NextMoveResponse>>(
      "/api/ettin/next-move",
      payload,
      signal,
    );
    return normalizeNextMoveResponse(data);
  } catch {
    return ABSTAIN_RESPONSE;
  }
}

export async function sendNextMoveFeedback(payload: NextMoveFeedbackPayload): Promise<void> {
  if (!payload.impressionId || !payload.threadId || !payload.runId) return;
  try {
    await nextMoveFetch<{ readonly ok: boolean }>("/api/ettin/next-move/feedback", payload);
  } catch {
    // Non-fatal telemetry: never block sending or typing.
  }
}

export async function sendNextMoveMessage(payload: {
  readonly threadId: string;
  readonly sentText: string;
  readonly source?: "jon_typed" | "jon_tap";
  readonly project?: string;
}): Promise<void> {
  if (!payload.threadId || !payload.sentText.trim()) return;
  try {
    await nextMoveFetch<{ readonly ok: boolean }>("/api/ettin/next-move/message", payload);
  } catch {
    // Non-fatal: Ettin's DB watcher also catches up on sent messages.
  }
}
