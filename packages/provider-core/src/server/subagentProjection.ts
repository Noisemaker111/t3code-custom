import type {
  EventId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Actor,
  OrchestrationV2ConversationMessage,
  OrchestrationV2CreationSource,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderRef,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { derive } from "./IdAllocator.ts";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function trimmed(value: string | null | undefined): string | undefined {
  const result = value?.trim();
  return result && result.length > 0 ? result : undefined;
}

export function subagentThreadTitle(input: {
  readonly parentTitle: string;
  readonly title?: string | null;
  readonly prompt: string;
  readonly ordinal: number;
}): string {
  const detail = trimmed(input.title) ?? trimmed(input.prompt);
  if (detail === undefined) {
    return `${input.parentTitle} subagent ${input.ordinal}`;
  }
  if (detail.length <= 72) return detail;
  let prefix = "";
  for (const { segment } of titleGraphemes.segment(detail)) {
    if (prefix.length + segment.length > 69) break;
    prefix += segment;
  }
  return `${prefix}...`;
}

export function makeSubagentChildThread(input: {
  readonly parentThread: OrchestrationV2AppThread;
  readonly childThreadId: ThreadId;
  readonly parentNodeId: NodeId;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}): OrchestrationV2AppThread {
  // The remote parent delegated the parent thread, not its subagents.
  // Nor does a subagent take part in its parent's move.
  const { delegatedFrom: _delegatedFrom, handoff: _handoff, ...inherited } = input.parentThread;
  return {
    ...inherited,
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    id: input.childThreadId,
    title: input.title,
    titleRegeneration: null,
    titleRenamed: false,
    linkedPullRequest: null,
    pullRequests: [],
    historyOrigin: undefined,
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: input.parentThread.id,
      relationshipToParent: "subagent",
      rootThreadId: input.parentThread.lineage.rootThreadId,
    },
    forkedFrom: {
      type: "node",
      nodeId: input.parentNodeId,
    },
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    autoSettleDisabledAt: null,
    // A guest link belongs to the thread it was made for.
    guestShare: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function makeSubagentConversationArtifacts(input: {
  readonly messageId: MessageId;
  readonly senderThreadId?: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: OrchestrationV2ProviderRef | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly workflowScript?: boolean;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): {
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    role: input.role,
    ...(input.role === "user" && input.senderThreadId !== undefined
      ? { senderThreadId: input.senderThreadId }
      : {}),
    ...(input.role === "user" && input.workflowScript !== undefined
      ? { workflowScript: input.workflowScript }
      : {}),
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: input.now,
    updatedAt: input.now,
  };
  const base = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    messageId: input.messageId,
    text: input.text,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "user"
      ? {
          ...base,
          createdBy: "agent",
          creationSource: "provider",
          type: "user_message",
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
          inputIntent: "turn_start",
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          streaming: false,
        };
  return { message, turnItem };
}

/** Run signal of the notice that carries a provider's stop reason on a completed run. */
export const PROVIDER_STOP_REASON_SIGNAL = "provider-stop-reason";

/** Turn item types `subagentResultForRun` reads; load at least these for its projection. */
export const SUBAGENT_RESULT_TURN_ITEM_TYPES = [
  "assistant_message",
  "error",
  "system_notice",
  "run_interrupt_result",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** The item carrying a provider's stop reason for a run, which its delegated result ends with. */
export function subagentStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
) {
  // Codex ends a hook-stopped turn as completed or interrupted, depending on its version.
  const ids = [
    derive.runSignalTurnItem({ runId: run.id, signal: PROVIDER_STOP_REASON_SIGNAL }),
    derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
  ];
  return projection.turnItems.find(
    (
      item,
    ): item is Extract<
      OrchestrationV2TurnItem,
      { readonly type: "system_notice" | "run_interrupt_result" }
    > =>
      ids.includes(item.id) &&
      item.status !== "cancelled" &&
      (item.type === "system_notice" || item.type === "run_interrupt_result"),
  );
}

/** The signal of the handoff T3 writes into a stopped delegated run. */
const STOP_HANDOFF_SIGNAL = "stop-handoff";

export const stopHandoffTurnItemId = (runId: OrchestrationV2Run["id"]) =>
  derive.runSignalTurnItem({ runId, signal: STOP_HANDOFF_SIGNAL });

function stopHandoffNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
) {
  if (run.status !== "interrupted" && run.status !== "cancelled") return undefined;
  const id = stopHandoffTurnItemId(run.id);
  return projection.turnItems.find(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }> =>
      item.id === id && item.type === "system_notice",
  );
}

function withStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
  text: string,
): string {
  const notice = subagentStopNotice(projection, run);
  return notice === undefined ? text : `${text}\n\n${notice.message}`;
}

type MonitorNotice = Pick<OrchestrationV2ConversationMessage, "runId" | "notification">;

/**
 * Monitor-update runs that are never a task's work: queued ones, which can wait on a usage limit
 * without a hold, and completed ones, which only acknowledged the update. One executing, or one
 * that ended without completing, may have stopped or lost the work the task waits on.
 */
export function monitorUpdateRunIds(
  messages: ReadonlyArray<MonitorNotice>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>,
) {
  const updateRunIds = new Set(
    messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome === "updated",
      )
      .map((message) => message.runId),
  );
  return new Set(
    runs.flatMap((run) =>
      (run.status === "completed" || run.status === "queued") && updateRunIds.has(run.id)
        ? [run.id]
        : [],
    ),
  );
}

/**
 * The same task's completed runs before `run`, latest first: where its report is when `run`
 * completed without saying anything. Ends at another task's run or at any other outcome.
 */
export function delegatedTaskReportRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<MonitorNotice>;
  },
  run: OrchestrationV2Run,
  options?: { readonly keepReport?: boolean },
): ReadonlyArray<OrchestrationV2Run> {
  if (run.status !== "completed") return [];
  // A report can come from a monitor-woken run, so keeping it means reading those too.
  const monitorRuns =
    options?.keepReport === true
      ? new Set<OrchestrationV2Run["id"]>()
      : monitorUpdateRunIds(projection.messages, projection.runs);
  const earlier = projection.runs
    .filter(
      (candidate) =>
        candidate.id !== run.id &&
        candidate.startedAt !== null &&
        candidate.status !== "rolled_back" &&
        !monitorRuns.has(candidate.id) &&
        runRanAfter(run, candidate),
    )
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : 1));
  const end = earlier.findIndex(
    (candidate) =>
      candidate.status !== "completed" || candidate.delegatedTaskId !== run.delegatedTaskId,
  );
  return end === -1 ? earlier : earlier.slice(0, end);
}

const CORRECTION =
  /\b(?:correction|retract|supersedes|disregard|incorrect|(?:was|were|is) wrong|actually|instead|revised|invalidates?|false positive)\b/i;

// Stop hooks can produce a second final answer containing only checkout housekeeping.
// Keep that update verbatim after the report. A new technical answer still supersedes it.
function isCheckoutUpdate(text: string) {
  return (
    text.length <= 360 &&
    /\b(?:commits?|committed|uncommitted|push(?:ed|es|ing)?|unpushed|working tree|worktree|clean tree|git status|(?:nothing to|cannot|can['’]t|unable to) land|landing (?:is |was )?(?:deferred|blocked|left to|reserved|pending)|ahead of origin|in sync with origin)\b/i.test(
      text,
    ) &&
    !CORRECTION.test(text)
  );
}

/**
 * What started a run: `asked` is the delegation, a thread, a person or a schedule; `wake` is the
 * child's own background work or subagents reporting; `note` is a tool's message with no sender.
 */
export function delegatedRunOpener(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  run: OrchestrationV2Run,
): "asked" | "wake" | "note" {
  if (run.ordinal === 1 || run.restartContinuationOfRunId !== undefined) return "asked";
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined) return "asked";
  if (message.notification !== undefined || message.delegatedCompletion !== undefined)
    return "wake";
  return run.delegatedTaskId === undefined &&
    message.createdBy === "agent" &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined
    ? "note"
    : "asked";
}

const isFullReport = (report: string, later: string) => later.length * 2 >= report.length;

const NO_NEWS =
  /\bnothing (?:in \S+(?: \S+){0,2} |here |has )?(?:changes|changed|needs|to do)\b|\bchanges nothing\b|\bno change\b|\b(?:report|results?)\b[^.\n]{0,40}\b(?:stands?|unchanged|final)\b|\b(?:already|what I(?:['’]ve)?) reported\b/i;

/** What a later message adds to a report: all but the paragraphs saying that nothing changed. */
export function laterMessageAddition(report: string, later: string): string {
  if (isFullReport(report, later) && !report.includes(later)) return later;
  return later
    .split(/\n\s*\n/)
    .filter(
      (paragraph) =>
        !report.includes(paragraph) && (CORRECTION.test(paragraph) || !NO_NEWS.test(paragraph)),
    )
    .join("\n\n");
}

/** The report of a run nobody asked for, with what it added; undefined when `run` was asked for. */
function keptReport(
  projection: Parameters<typeof subagentResultForRun>[0],
  run: OrchestrationV2Run,
) {
  if (delegatedRunOpener(projection.messages, run) === "asked") return undefined;
  const earlier = delegatedTaskReportRuns(
    { runs: projection.runs ?? [], messages: projection.messages },
    run,
    { keepReport: true },
  );
  const asked = earlier.findIndex(
    (candidate) => delegatedRunOpener(projection.messages, candidate) === "asked",
  );
  const runs = [run, ...(asked === -1 ? earlier : earlier.slice(0, asked + 1))];
  let kept: ReturnType<typeof resultOfRun> | undefined;
  for (const candidate of runs.toReversed()) {
    const said = resultOfRun(projection, candidate);
    if (said.messageId === null && said.turnItemId === null) continue;
    // The child's own background work ends in its report, so a full one takes the place of
    // "still waiting". A tool's note never does.
    if (
      kept === undefined ||
      (delegatedRunOpener(projection.messages, candidate) === "wake" &&
        isFullReport(kept.text, said.text))
    ) {
      kept = said;
      continue;
    }
    const addition = laterMessageAddition(kept.text, said.text);
    kept = { ...said, text: addition === "" ? kept.text : `${kept.text}\n\n${addition}` };
  }
  return kept;
}

/**
 * `runs` scopes where a run that completed without saying anything finds its report, see
 * `delegatedTaskReportRuns`. The projection must hold the assistant records of every run given.
 * `keepReport` also needs their user messages, and keeps a report from being replaced by a short
 * message the child wrote after something other than a request woke it.
 */
export function subagentResultForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns"> & {
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly keepReport?: boolean;
  },
  run: OrchestrationV2Run,
): ReturnType<typeof resultOfRun> {
  const handoff = stopHandoffNotice(projection, run);
  if (handoff !== undefined)
    return { text: handoff.message, messageId: null, turnItemId: handoff.id };
  const kept =
    projection.keepReport === true && run.status === "completed"
      ? keptReport(projection, run)
      : undefined;
  if (kept !== undefined) return kept;
  const result = resultOfRun(projection, run);
  const checkoutOnly = run.delegatedTaskId != null && isCheckoutUpdate(result.text);
  if (
    run.status !== "completed" ||
    (!checkoutOnly && (result.messageId !== null || result.turnItemId !== null)) ||
    subagentStopNotice(projection, run) !== undefined
  )
    return result;
  for (const earlier of delegatedTaskReportRuns(
    { runs: projection.runs ?? [], messages: projection.messages },
    run,
  )) {
    const report = resultOfRun(projection, earlier);
    if (report.messageId === null && report.turnItemId === null) continue;
    if (!checkoutOnly) return report;
    if (isCheckoutUpdate(report.text)) continue;
    if (report.text.length > result.text.length) {
      return { ...result, text: `${report.text}\n\n${result.text}` };
    }
    return result;
  }
  return result;
}

function resultOfRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
  run: OrchestrationV2Run,
): {
  readonly text: string;
  readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
  readonly turnItemId: OrchestrationV2TurnItem["id"] | null;
} {
  const items = projection.turnItems
    .filter(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
        candidate.runId === run.id &&
        candidate.type === "assistant_message" &&
        candidate.text.trim().length > 0,
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  const turnItem = items[0] ?? null;
  const messages = projection.messages.filter(
    (candidate) =>
      candidate.runId === run.id &&
      candidate.role === "assistant" &&
      candidate.text.trim().length > 0,
  );
  // Prefer turn item order; providers can finalize messages with identical timestamps.
  const byTime = () =>
    messages.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    );
  const message =
    messages.find((candidate) => candidate.id === turnItem?.messageId) ?? byTime()[0] ?? null;
  const failure =
    run.status === "failed"
      ? projection.turnItems
          .filter((item) => item.runId === run.id && item.type === "error")
          .toSorted((left, right) => right.ordinal - left.ordinal)[0]
      : undefined;
  const reportBeforeFailure =
    failure !== undefined && turnItem !== null && turnItem.ordinal < failure.ordinal
      ? (message?.text ?? turnItem.text)
      : undefined;
  let report = message?.text ?? turnItem?.text;
  if (run.status === "completed" && report && isCheckoutUpdate(report)) {
    const previous = items
      .slice(1)
      .find(
        (item) =>
          item.delivery !== "async" &&
          (item.phase === "final_answer" || item.phase === undefined) &&
          !isCheckoutUpdate(item.text),
      );
    const prior = previous
      ? (messages.find((candidate) => candidate.id === previous.messageId)?.text ?? previous.text)
      : turnItem === null
        ? byTime().find((candidate) => !isCheckoutUpdate(candidate.text))?.text
        : undefined;
    if (
      prior &&
      prior !== report &&
      (previous?.phase === "final_answer" || prior.length > Math.max(240, report.length))
    ) {
      report = `${prior}\n\n${report}`;
    }
  }
  const text =
    (failure?.type === "error"
      ? reportBeforeFailure === undefined
        ? failure.failure.message
        : `${failure.failure.message}\n\nLast assistant message before the run failed:\n\n${reportBeforeFailure}`
      : undefined) ??
    withStopNotice(
      projection,
      run,
      report ??
        (run.status === "completed"
          ? "Child task completed without an assistant result."
          : `Child task ended with status ${run.status}.`),
    );
  return {
    text,
    messageId: failure === undefined ? (message?.id ?? turnItem?.messageId ?? null) : null,
    turnItemId: failure?.id ?? turnItem?.id ?? null,
  };
}

export function subagentHoldsCompletion(
  task: Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">,
): boolean {
  return (
    isOrchestrationV2WorkActive(task.status) ||
    // Publishing a child's result precedes scheduling its parent's wake.
    // The parent still owes that follow-up even between those transactions.
    (task.status !== "idle" &&
      (task.completionDelivery?.state === "pending" ||
        task.completionDelivery?.state === "claimed"))
  );
}

/**
 * `unsettled`: the task has no result and no cancel, so a Monitor-woken run that completed
 * continued its wait and is its work, not an acknowledgement after its report. A cancel keeps
 * the run it stopped as the result.
 */
export function delegatedTaskProgress(
  projection: {
    readonly runs: OrchestrationV2ThreadProjection["runs"];
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "notification" | "createdBy">
    >;
    readonly subagents: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
    >;
  },
  options?: { readonly unsettled?: boolean },
) {
  const terminal = (status: string) =>
    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
  const monitorRuns = monitorUpdateRunIds(
    projection.messages,
    options?.unsettled === true
      ? projection.runs.filter((run) => run.status === "queued")
      : projection.runs,
  );
  const workRuns = projection.runs.filter(
    (run) => !monitorRuns.has(run.id) && run.status !== "rolled_back",
  );
  const held = (run: OrchestrationV2Run) => run.status === "queued" && run.queueHeld === true;
  const active = workRuns.some((run) => !terminal(run.status) && !held(run));
  // Held wakes wait on nobody, but a held message the user wrote is the child's next work.
  const userRunIds = new Set(
    projection.messages.flatMap((message) =>
      message.createdBy === "user" && message.notification === undefined && message.runId !== null
        ? [message.runId]
        : [],
    ),
  );
  const awaitsUserRun = workRuns.some((run) => held(run) && userRunIds.has(run.id));
  const children =
    projection.subagents.some(subagentHoldsCompletion) ||
    projection.providerThreads.some(
      (thread) =>
        backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        // Between a run ending and the wake it owes starting, nothing else says more is coming.
        (thread.pendingBackgroundTasks ?? []).some((task) => task.wakeOwed === true),
    );
  const resultRun = workRuns
    .filter((run) => terminal(run.status) && (run.startedAt !== null || run.ordinal === 1))
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0))[0];
  return {
    state:
      active || awaitsUserRun || resultRun === undefined
        ? ("working" as const)
        : children
          ? ("waiting_for_children" as const)
          : ("result_available" as const),
    resultRun,
    /** Working only because of a held message the user wrote, which a cancel does not wait for. */
    onlyAwaitsUserRun: awaitsUserRun && !active && resultRun !== undefined,
  };
}

function writtenIds(
  emitted: ReadonlyArray<OrchestrationV2DomainEvent>,
  type: "subagent.updated" | "node.updated" | "turn-item.updated" | "provider-turn.updated",
): ReadonlySet<string> {
  return new Set(emitted.flatMap((event) => (event.type === type ? [event.payload.id] : [])));
}

export const endOrphanedNativeSubagent = Effect.fn("subagentProjection.endOrphanedNativeSubagent")(
  function* <E>(input: {
    readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
    readonly subagentId: NodeId;
    readonly status: "completed" | "failed" | "interrupted" | "cancelled";
    readonly completedAt?: DateTime.Utc;
    readonly result?: string | null;
    readonly now: DateTime.Utc;
    readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly allocateEventId: () => Effect.Effect<EventId, E>;
  }) {
    const { now, status, subagentId, completedAt = now } = input;
    const subagent = input.projection.subagents.find((entry) => entry.id === subagentId);
    if (subagent?.origin !== "provider_native") return [];
    const node = input.projection.nodes.find((entry) => entry.id === subagentId);
    const item = input.projection.turnItems.find(
      (entry) => entry.type === "subagent" && entry.subagentId === subagentId,
    );
    const scope = {
      threadId: subagent.threadId,
      ...(subagent.runId === null ? {} : { runId: subagent.runId }),
      nodeId: subagentId,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
    };
    const events: Array<OrchestrationV2DomainEvent> = [];
    // An idle worker is already settled. Only the live session could still attest it was waiting.
    if (subagent.parked === true && subagent.status === "idle") {
      if (writtenIds(input.emitted, "subagent.updated").has(subagentId)) return events;
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: { ...Struct.omit(subagent, ["parked"]), updatedAt: now },
      });
      return events;
    }
    if (
      isOrchestrationV2WorkActive(subagent.status) &&
      !writtenIds(input.emitted, "subagent.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: {
          ...subagent,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    if (
      node !== undefined &&
      isOrchestrationV2WorkActive(node.status) &&
      !writtenIds(input.emitted, "node.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        payload: { ...node, status, completedAt },
      });
    }
    if (
      item !== undefined &&
      isOrchestrationV2WorkActive(item.status) &&
      !writtenIds(input.emitted, "turn-item.updated").has(item.id)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        payload: {
          ...item,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    return events;
  },
);

export const endRunlessRootTurns = Effect.fn("subagentProjection.endRunlessRootTurns")(function* <
  E,
>(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "nodes" | "providerTurns" | "turnItems"
  >;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly completedAt?: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
}) {
  const { now, status, completedAt = now } = input;
  const endedNodeIds = writtenIds(input.emitted, "node.updated");
  const endedItemIds = writtenIds(input.emitted, "turn-item.updated");
  const endedProviderTurnIds = writtenIds(input.emitted, "provider-turn.updated");
  const scope = {
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
    occurredAt: now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const node of input.projection.nodes) {
    if (
      node.kind !== "root_turn" ||
      node.runId !== null ||
      !isOrchestrationV2WorkActive(node.status)
    ) {
      continue;
    }
    if (!endedNodeIds.has(node.id)) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        nodeId: node.id,
        payload: { ...node, status, completedAt },
      });
    }
    for (const item of input.projection.turnItems) {
      if (
        item.nodeId !== node.id ||
        item.runId !== null ||
        !isOrchestrationV2WorkActive(item.status) ||
        endedItemIds.has(item.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        nodeId: node.id,
        payload: {
          ...item,
          status:
            status === "completed" &&
            (item.type === "command_execution" || item.type === "dynamic_tool")
              ? "failed"
              : status,
          completedAt,
          updatedAt: now,
          ...(item.type === "reasoning" || item.type === "assistant_message"
            ? { streaming: false }
            : {}),
        },
      });
    }
    for (const providerTurn of input.projection.providerTurns) {
      if (
        providerTurn.nodeId !== node.id ||
        providerTurn.runAttemptId !== null ||
        !isOrchestrationV2WorkActive(providerTurn.status) ||
        endedProviderTurnIds.has(providerTurn.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "provider-turn.updated",
        nodeId: node.id,
        payload: { ...providerTurn, status, completedAt },
      });
    }
  }
  return events;
});
