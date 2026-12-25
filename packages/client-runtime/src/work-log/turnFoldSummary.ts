import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { type M, msg, plural, part } from "gt-i18n";

import { workEntryDisplayIndicatesToolFailure } from "./presentation.ts";

type WorkEntry = Parameters<typeof workEntryDisplayIndicatesToolFailure>[0];

/** One thing inside a turn's fold: its item, and its work row when it has one. */
export interface TurnFoldStep {
  readonly item: OrchestrationV2TurnItem | undefined;
  readonly entry?: WorkEntry | undefined;
}

/**
 * How many of each thing a fold holds. Kept as numbers so deriving a long timeline
 * stays cheap: only a row that is drawn turns them into words.
 */
export type TurnFoldTally = Readonly<Record<string, number>>;

type StepKind = "command" | "message" | "worker" | "thread" | "edit" | "other";
type Outcome = "failed" | "refused" | "stopped";

const MESSAGE_TOOLS = new Set(["t3_thread_send", "send_message", "sendmessage", "send_input"]);
const WORKER_TOOLS = new Set([
  "delegate_task",
  "delegate_batch",
  "invoke_subagent",
  "spawn_agent",
  "agent",
  "task",
]);
const THREAD_TOOLS = new Set(["t3_thread_launch", "t3_thread_start", "create_threads"]);

function toolId(toolName: string | null | undefined): string {
  const name = toolName?.trim().toLowerCase() ?? "";
  return resolveT3McpToolId(toolName) ?? name.split(/__|[.:/]/u).at(-1) ?? name;
}

function stepKind({ item, entry }: TurnFoldStep): StepKind | null {
  const type = item?.type ?? entry?.itemType;
  if (type === "command_execution") return "command";
  if (type === "file_change") return "edit";
  if (type === "file_search" || type === "web_search") return "other";
  if (type !== "dynamic_tool") return null;
  const id = toolId(item?.type === "dynamic_tool" ? item.toolName : undefined);
  if (MESSAGE_TOOLS.has(id)) return "message";
  if (WORKER_TOOLS.has(id)) return "worker";
  if (THREAD_TOOLS.has(id)) return "thread";
  return "other";
}

/** How many things one call did: a batch sends or starts several at once. */
function stepSize(item: OrchestrationV2TurnItem | undefined): number {
  if (item?.type !== "dynamic_tool") return 1;
  const input = item.input as { tasks?: unknown; threads?: unknown } | null | undefined;
  const batch = input?.tasks ?? input?.threads;
  return Array.isArray(batch) && batch.length > 0 ? batch.length : 1;
}

function stepOutcome({ item, entry }: TurnFoldStep): Outcome | null {
  if (item?.type === "subagent") {
    if (item.status === "failed") return "failed";
    return item.status === "cancelled" || item.status === "interrupted" ? "stopped" : null;
  }
  const notRun = item?.toolNonExecutionKind;
  if (notRun === "cancelled" || notRun === "interrupted") return "stopped";
  if (notRun !== undefined || entry?.toolLifecycleStatus === "declined") return "refused";
  if (entry?.toolLifecycleStatus === "stopped") return "stopped";
  return entry && workEntryDisplayIndicatesToolFailure(entry) ? "failed" : null;
}

const OUTCOMES: ReadonlyArray<Outcome> = ["failed", "refused", "stopped"];
const PROBLEM_NOUNS = ["command", "message", "worker", "step"] as const;
type ProblemNoun = (typeof PROBLEM_NOUNS)[number];

function problemLabel(noun: ProblemNoun, outcome: Outcome, count: number, resolve: M): string {
  const values = { count };
  switch (`${noun} ${outcome}` as const) {
    case "command failed":
      return resolve(
        msg`${plural(values, { one: part`${values} command failed`, other: part`${values} commands failed` })}`,
      );
    case "command refused":
      return resolve(
        msg`${plural(values, { one: part`${values} command refused`, other: part`${values} commands refused` })}`,
      );
    case "command stopped":
      return resolve(
        msg`${plural(values, { one: part`${values} command stopped`, other: part`${values} commands stopped` })}`,
      );
    case "message failed":
      return resolve(
        msg`${plural(values, { one: part`${values} message failed`, other: part`${values} messages failed` })}`,
      );
    case "message refused":
      return resolve(
        msg`${plural(values, { one: part`${values} message refused`, other: part`${values} messages refused` })}`,
      );
    case "message stopped":
      return resolve(
        msg`${plural(values, { one: part`${values} message stopped`, other: part`${values} messages stopped` })}`,
      );
    case "worker failed":
      return resolve(
        msg`${plural(values, { one: part`${values} worker failed`, other: part`${values} workers failed` })}`,
      );
    case "worker refused":
      return resolve(
        msg`${plural(values, { one: part`${values} worker refused`, other: part`${values} workers refused` })}`,
      );
    case "worker stopped":
      return resolve(
        msg`${plural(values, { one: part`${values} worker stopped`, other: part`${values} workers stopped` })}`,
      );
    case "step failed":
      return resolve(
        msg`${plural(values, { one: part`${values} step failed`, other: part`${values} steps failed` })}`,
      );
    case "step refused":
      return resolve(
        msg`${plural(values, { one: part`${values} step refused`, other: part`${values} steps refused` })}`,
      );
    case "step stopped":
      return resolve(
        msg`${plural(values, { one: part`${values} step stopped`, other: part`${values} steps stopped` })}`,
      );
  }
}

export function tallyTurnFold(steps: ReadonlyArray<TurnFoldStep>): TurnFoldTally {
  const tally: Record<string, number> = {};
  const add = (key: string, count: number) => {
    if (count > 0) tally[key] = (tally[key] ?? 0) + count;
  };
  let workerCards = 0;
  for (const step of steps) {
    const { item } = step;
    // A long turn's history arrives as one anchor standing in for the steps behind it.
    if (item?.deferredWork) add("more", item.deferredWork.itemCount - 1);
    const card = item?.type === "subagent";
    const kind = card ? "worker" : stepKind(step);
    if (kind === null) continue;
    const outcome = stepOutcome(step);
    const size = stepSize(item);
    if (outcome !== null) {
      // Commands read best by name; edits and other tools are all "steps".
      const noun = kind === "command" || kind === "message" || kind === "worker" ? kind : "step";
      add(`${noun} ${outcome}`, size);
    }
    if (card) workerCards += 1;
    // The command total counts every attempt; a message or worker that failed never happened.
    else if (outcome === null || kind === "command") add(kind, size);
  }
  // A provider can report one worker as both a call and a card.
  if (workerCards > (tally.worker ?? 0)) tally.worker = workerCards;
  return tally;
}

/** The tally in plain words, trouble first. Zero counts are left out. */
export function describeTurnFold(
  tally: TurnFoldTally,
  resolve: M,
): { readonly problems: ReadonlyArray<string>; readonly counts: ReadonlyArray<string> } {
  const problems = OUTCOMES.flatMap((outcome) =>
    PROBLEM_NOUNS.flatMap((noun) => {
      const count = tally[`${noun} ${outcome}`];
      return count ? [problemLabel(noun, outcome, count, resolve)] : [];
    }),
  );
  const counts: string[] = [];
  const add = (key: string, label: (values: { count: number }) => string) => {
    const count = tally[key];
    if (count) counts.push(label({ count }));
  };
  add("message", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} message sent`, other: part`${values} messages sent` })}`,
    ),
  );
  add("worker", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} worker started`, other: part`${values} workers started` })}`,
    ),
  );
  add("thread", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} thread started`, other: part`${values} threads started` })}`,
    ),
  );
  add("command", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} command`, other: part`${values} commands` })}`,
    ),
  );
  add("edit", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} file change`, other: part`${values} file changes` })}`,
    ),
  );
  add("other", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} other step`, other: part`${values} other steps` })}`,
    ),
  );
  add("more", (values) =>
    resolve(
      msg`${plural(values, { one: part`${values} more step`, other: part`${values} more steps` })}`,
    ),
  );
  return { problems, counts };
}
