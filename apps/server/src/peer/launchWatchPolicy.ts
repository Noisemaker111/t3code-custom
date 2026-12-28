/**
 * Pure policy for `LaunchWatches`: prevents duplicate completion notices when an
 * external alert owner (such as HQ's `hq alert`) already watches a caller's workers,
 * deduplicates watches per `(callerId, threadId)`, respects `notifyOnCompletion: false`,
 * and drops stale notices once a worker has already moved onto a newer run.
 */

export interface ExternalWatchers {
  readonly owners: ReadonlySet<string>;
  readonly watch: ReadonlyMap<string, ReadonlySet<string>>;
}

export const EMPTY_EXTERNAL_WATCHERS: ExternalWatchers = {
  owners: new Set(),
  watch: new Map(),
};

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export const parseExternalWatchers = (raw: string): ExternalWatchers => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return EMPTY_EXTERNAL_WATCHERS;
    const record = parsed as Record<string, unknown>;
    const owners = new Set<string>();
    if (isStringArray(record.owners)) {
      for (const id of record.owners) {
        if (id.length > 0) owners.add(id);
      }
    }
    const watch = new Map<string, ReadonlySet<string>>();
    if (typeof record.watch === "object" && record.watch !== null && !Array.isArray(record.watch)) {
      for (const [ownerId, list] of Object.entries(record.watch as Record<string, unknown>)) {
        if (ownerId.length === 0 || !isStringArray(list)) continue;
        watch.set(ownerId, new Set(list.filter((id) => id.length > 0)));
      }
    }
    return { owners, watch };
  } catch {
    return EMPTY_EXTERNAL_WATCHERS;
  }
};

/** True when an external alert owner (e.g. `hq alert`) already covers `(callerId, threadId)`. */
export const isExternallyWatched = (
  watchers: ExternalWatchers,
  callerId: string,
  threadId: string,
  opts?: { readonly alertOff?: boolean | undefined },
): boolean => {
  if (opts?.alertOff === true) return false;
  if (watchers.owners.has(callerId)) return true;
  const owned = watchers.watch.get(callerId);
  if (owned === undefined) return false;
  return owned.has(threadId) || owned.size > 0;
};

export interface WatchSendInput {
  readonly callerId: string | undefined;
  readonly threadId: string;
  readonly taskId: string | undefined;
  readonly delivery: string;
  readonly notifyOnCompletion: boolean | undefined;
  readonly targetCreatedBy: string | undefined;
  readonly hasReverseWatch: boolean;
  readonly externallyWatched: boolean;
}

export const decideWatchSend = (input: WatchSendInput): "watch" | "unwatch" | "skip" => {
  if (
    input.callerId === undefined ||
    input.callerId === input.threadId ||
    input.taskId !== undefined
  ) {
    return "skip";
  }
  if (input.notifyOnCompletion === false || input.externallyWatched) {
    return "unwatch";
  }
  if (
    input.notifyOnCompletion !== true ||
    (input.delivery !== "started" && input.delivery !== "queued")
  ) {
    return "skip";
  }
  if (input.hasReverseWatch || input.targetCreatedBy !== "agent") {
    return "skip";
  }
  return "watch";
};

export interface NotifyDecisionInput {
  readonly status: string;
  readonly callerDeletedOrArchived: boolean;
  readonly stillOpen: boolean;
  readonly externallyWatched: boolean;
  readonly latestRunId: string | undefined;
  readonly watchRunId: string;
  readonly targetSettledOrGone?: boolean | undefined;
  /** The thread already wrote to its launcher during the run that ended. */
  readonly alreadyReported?: boolean | undefined;
}

export const shouldNotifyLaunchWatch = (input: NotifyDecisionInput): boolean => {
  if (!input.stillOpen) return false;
  if (input.status === "gone") return false;
  if (input.callerDeletedOrArchived) return false;
  if (input.externallyWatched) return false;
  if (input.targetSettledOrGone === true) return false;
  if (input.alreadyReported === true && input.status === "completed") return false;
  if (input.latestRunId !== undefined && input.latestRunId !== input.watchRunId) return false;
  return true;
};

const asksQuestion = (reply: string | undefined): boolean =>
  /\?[*_`"')\]]*$/.test(reply?.trim() ?? "");

/** A turn that ended while its pull request is still being merged is a pause, not an ending. */
export const isPausedOnPullRequest = (input: {
  readonly status: string;
  readonly reply: string | undefined;
  readonly watchesPullRequest: boolean;
}): boolean =>
  input.status === "completed" && input.watchesPullRequest && !asksQuestion(input.reply);

const NOTICE_MESSAGE_CHARS = 2_000;

/** The longest run of whole sentences or lines that fits; a single longer one is cut at a word. */
const wholeSentences = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  let end = 0;
  for (const match of head.matchAll(/[.!?][*_`"')\]]*(?=\s)|\n/g)) {
    end = match.index + match[0].length;
  }
  return (end > 0 ? head.slice(0, end) : head.replace(/\s+\S*$/, "")).trimEnd();
};

/** What the launching agent reads: how the thread ended and its final message. */
export const launchNoticeText = (input: {
  readonly target: string;
  readonly status: string;
  readonly reply: string | undefined;
  /** How to read the thread, as `t3_thread_read` arguments. */
  readonly read: string;
}): string => {
  const reply = input.reply?.trim() ?? "";
  const ending =
    input.status === "failed"
      ? "failed"
      : input.status === "cancelled" || input.status === "interrupted"
        ? "was stopped"
        : input.status !== "completed"
          ? `ended: ${input.status}`
          : asksQuestion(reply)
            ? "asked a question"
            : "finished";
  const lead = `The thread you launched, ${input.target}, ${ending}`;
  if (reply === "") {
    return `${lead} without a final message. Read it with t3_thread_read ${input.read}.`;
  }
  const shown = wholeSentences(reply, NOTICE_MESSAGE_CHARS);
  const cut =
    shown === reply ? "" : `\n\n[Cut here. Read the rest with t3_thread_read ${input.read}.]`;
  return `${lead}. Its final message:\n\n${shown}${cut}`;
};

export const replaceWatchesForPair = <
  T extends { readonly callerId: string; readonly threadId: string },
>(
  open: Map<string, T>,
  key: string,
  entry: T,
): number => {
  let removed = 0;
  for (const [otherKey, other] of open.entries()) {
    if (
      otherKey !== key &&
      other.callerId === entry.callerId &&
      other.threadId === entry.threadId
    ) {
      open.delete(otherKey);
      removed += 1;
    }
  }
  open.set(key, entry);
  return removed;
};

export const unwatchPair = <T extends { readonly callerId: string; readonly threadId: string }>(
  open: Map<string, T>,
  callerId: string,
  threadId: string,
): number => {
  let removed = 0;
  for (const [otherKey, other] of open.entries()) {
    if (other.callerId === callerId && other.threadId === threadId) {
      open.delete(otherKey);
      removed += 1;
    }
  }
  return removed;
};
