// Decides, without a model, whether a turn had friction worth reading. A clean turn yields
// nothing, so it costs nothing.
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export interface FrictionEvent {
  readonly kind: "command" | "tool" | "error" | "retry";
  /** The command or tool that was run. */
  readonly action: string;
  readonly symptom: string;
  /** The next command that succeeded, which is often the workaround. */
  readonly followedBy?: string;
}

const MAX_EVENTS = 12;
const ACTION_CHARS = 400;
const SYMPTOM_CHARS = 700;
const REPEATS = 3;
// Exit 1 from these means "no match" or "different", not a failure.
const QUIET_EXIT_ONE = /(^|[|;&]\s*)(rg|grep|diff|cmp|test|\[|pgrep|git\s+diff)\b[^|;&]*$/;

const head = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
// Errors end their output, so a long one keeps its tail.
const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);
const textOf = (value: unknown) =>
  typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? "");

type Command = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

function commandFailed(item: Command) {
  if (item.status === "cancelled" || item.status === "interrupted") return false;
  const exit = item.exitCode;
  if (exit === 1 && (QUIET_EXIT_ONE.test(item.input.trim()) || !item.output?.trim())) return false;
  return (
    (exit !== undefined && exit !== 0) ||
    item.status === "failed" ||
    item.outputIndicatesFailure === true
  );
}

function eventOf(item: OrchestrationV2TurnItem): FrictionEvent | undefined {
  switch (item.type) {
    case "command_execution":
      return commandFailed(item)
        ? {
            kind: "command",
            action: head(item.input, ACTION_CHARS),
            symptom: `${item.exitCode === undefined ? "failed" : `exit ${item.exitCode}`}: ${tail(item.output ?? "", SYMPTOM_CHARS)}`,
          }
        : undefined;
    case "dynamic_tool":
      return item.status === "failed"
        ? {
            kind: "tool",
            action: head(`${item.toolName ?? "tool"} ${textOf(item.input)}`, ACTION_CHARS),
            symptom: tail(textOf(item.output), SYMPTOM_CHARS),
          }
        : undefined;
    case "file_change":
      return item.status === "failed"
        ? { kind: "tool", action: `edit ${item.fileName}`, symptom: item.title ?? "edit failed" }
        : undefined;
    case "error":
      // Running out of usage is a bill, not a bug in any repository.
      return item.failure.class === "usage_limit"
        ? undefined
        : { kind: "error", action: item.title ?? "provider", symptom: item.failure.message };
    case "system_notice":
      return item.level === "error"
        ? { kind: "error", action: item.title ?? "notice", symptom: item.message }
        : undefined;
    default:
      return undefined;
  }
}

export function extractFriction(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<FrictionEvent> {
  const ordered = items.toSorted((a, b) => a.ordinal - b.ordinal);
  const events: Array<FrictionEvent> = [];
  const runs = new Map<string, number>();
  for (const [index, item] of ordered.entries()) {
    if (item.type === "command_execution") {
      runs.set(item.input, (runs.get(item.input) ?? 0) + 1);
    }
    const event = eventOf(item);
    if (event === undefined) continue;
    const next = ordered
      .slice(index + 1)
      .find(
        (later): later is Command =>
          later.type === "command_execution" &&
          later.status === "completed" &&
          !commandFailed(later),
      );
    events.push(next ? { ...event, followedBy: head(next.input, ACTION_CHARS) } : event);
  }
  for (const [command, count] of runs) {
    if (count >= REPEATS && events.length > 0) {
      events.push({
        kind: "retry",
        action: head(command, ACTION_CHARS),
        symptom: `run ${count} times in one turn`,
      });
    }
  }
  // The newest failures are the ones the turn ended on.
  return events.slice(-MAX_EVENTS);
}

/** What the agent said at the end of the turn, which often names the workaround. */
export function finalReply(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const reply = items
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .findLast((item) => item.type === "assistant_message");
  return reply?.type === "assistant_message" ? tail(reply.text, 1_500) : "";
}
