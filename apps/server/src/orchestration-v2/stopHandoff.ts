import { isJonLabEnabled, type OrchestrationV2TurnItem } from "@t3tools/contracts";

/**
 * A stopped helper is cut off at once, so it cannot be trusted to say what it did. The handoff is
 * built from what T3 already recorded about its run. Ettin's delegation audit counts a
 * `system_notice` with this title as the run's closing summary.
 */
export const STOP_HANDOFF_TITLE = "Stop handoff";

export const STOP_HANDOFF_TURN_ITEM_TYPES = [
  "assistant_message",
  "file_change",
  "command_execution",
  "run_interrupt_request",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const stopHandoffEnabled = (enabled: Readonly<Record<string, boolean>> | null | undefined) =>
  isJonLabEnabled(enabled, "stop-handoff");

type HandoffItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: (typeof STOP_HANDOFF_TURN_ITEM_TYPES)[number] }
>;

const isHandoffItem = (item: OrchestrationV2TurnItem): item is HandoffItem =>
  (STOP_HANDOFF_TURN_ITEM_TYPES as ReadonlyArray<string>).includes(item.type);

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const COMMIT = /\bgit\s+(?:-C\s+\S+\s+)?commit\b/;

function relativeTo(path: string, root: string | null) {
  const file = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const base = root?.replaceAll("\\", "/").replace(/\/$/, "");
  return base !== undefined && file.toLowerCase().startsWith(`${base.toLowerCase()}/`)
    ? file.slice(base.length + 1)
    : file;
}

function stopLine(reason: string | undefined) {
  const why = reason?.match(/^Stopped by (an agent|the user|user)\b:?\s*(.*)$/is);
  if (why === null || why === undefined) {
    return reason?.trim() ? `Stopped: ${clip(reason, 200)}.` : "Stopped.";
  }
  const by = why[1] === "an agent" ? "an agent" : "the user";
  return why[2]?.trim() ? `Stopped by ${by}: ${clip(why[2], 200)}.` : `Stopped by ${by}.`;
}

/** One run's handoff: who stopped it, its last words, what it left half-done, and where. */
export function stopHandoffText(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  thread: { readonly branch: string | null; readonly worktreePath: string | null },
): string {
  const items = turnItems.filter(isHandoffItem).toSorted((a, b) => a.ordinal - b.ordinal);
  const reason = items.findLast((item) => item.type === "run_interrupt_request")?.message;
  const said = items.flatMap((item) =>
    item.type === "assistant_message" && item.text.trim() ? [item.text] : [],
  );
  // The latest message is the report so far; the one before only gives context.
  const found = [
    ...said.slice(-2, -1).map((text) => clip(text, 300)),
    ...said.slice(-1).map((text) => clip(text, 1500)),
  ];
  const files = new Set<string>();
  let committed = false;
  for (const item of items) {
    if (item.type === "command_execution" && item.exitCode === 0 && COMMIT.test(item.input)) {
      committed = true;
    }
    if (item.type !== "file_change" || item.status !== "completed") continue;
    for (const path of [...(item.changes ?? []).map((change) => change.path), item.fileName]) {
      files.add(relativeTo(path, thread.worktreePath));
    }
  }
  const last = items.findLast((item) => item.type === "command_execution");
  const lastState =
    last === undefined
      ? undefined
      : last.status === "running" || last.status === "pending"
        ? "cut off by the stop"
        : last.status !== "completed"
          ? last.status
          : last.exitCode === undefined
            ? "finished"
            : `exit ${last.exitCode}`;
  const edited = [...files];
  const shown = edited.slice(0, 8).join(", ") + (edited.length > 8 ? ", …" : "");
  return [
    stopLine(reason),
    found.length === 0
      ? "Found: it reported nothing before the stop."
      : `Found (its last words): ${found.map((text) => `"${text}"`).join(" / ")}`,
    `Half-done: ${edited.length === 0 ? "no file edits" : `edited ${edited.length} file${edited.length === 1 ? "" : "s"} (${shown})`}, ${committed ? "some work committed" : "nothing committed"}${last === undefined ? "" : `; last command \`${clip(last.input, 160)}\` (${lastState})`}.`,
    `Where: ${thread.branch === null ? "no branch" : `branch ${thread.branch}`}${thread.worktreePath === null ? "" : ` in ${thread.worktreePath}`}.`,
  ].join("\n");
}
