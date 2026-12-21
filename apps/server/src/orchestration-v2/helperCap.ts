import { isJonLabEnabled, type OrchestrationV2Subagent } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** Jon's number: the most delegated helpers one chat runs at once. */
export const LIVE_HELPER_CAP = 2;

/** Statuses an unsettled task can have; a filter for reading a chat's live helpers. */
export const UNSETTLED_SUBAGENT_STATUSES = [
  "idle",
  "pending",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Subagent["status"]>;

const UNSETTLED: ReadonlySet<string> = new Set(UNSETTLED_SUBAGENT_STATUSES);

export const helperCapEnabled = (enabled: Readonly<Record<string, boolean>> | null | undefined) =>
  isJonLabEnabled(enabled, "helper-cap");

/**
 * A delegated task holding one of its chat's slots: started here or on a linked machine (a
 * batch task still in its queue has neither), unsettled, and still awaited (task_cancel
 * disposes the delivery before the child stops).
 */
export function isLiveHelper(task: OrchestrationV2Subagent): boolean {
  return (
    task.origin === "app_owned" &&
    UNSETTLED.has(task.status) &&
    task.completionDelivery?.state !== "disposed" &&
    (task.childThreadId !== null || task.remoteChild !== undefined)
  );
}

function helperName(task: OrchestrationV2Subagent): string {
  const name = (task.title ?? task.prompt).trim().split("\n")[0] ?? "";
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

/** A full chat; the refused command keeps its id, so the same request succeeds once a slot frees. */
export class HelperCapFullError extends Schema.TaggedError<HelperCapFullError>()(
  "HelperCapFullError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isHelperCapFull = Schema.is(HelperCapFullError);

/** The refusal under however many errors wrapped it on the way out. */
export function helperCapFullDetail(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && Predicate.isObject(current); depth += 1) {
    if (isHelperCapFull(current)) return current.detail;
    current = current.cause;
  }
  return undefined;
}

/** The refusal for one more helper in a chat whose slots are full; undefined while one is free. */
export function helperCapRefusal(
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string | undefined {
  const live = tasks.filter(isLiveHelper);
  if (live.length < LIVE_HELPER_CAP) return undefined;
  const named = live.map((task) => `"${helperName(task)}" (task ${task.id}, ${task.status})`);
  const list =
    named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  return `This chat already runs ${live.length} helpers, the most it may run at once (${LIVE_HELPER_CAP}): ${list}. Wait for one to finish, or stop one with task_cancel, then delegate again.`;
}
