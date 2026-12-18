import {
  CommandId,
  isJonLabEnabled,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  createSupervisorRunState,
  evaluateSilentCommandHang,
  evaluateSupervisorEvent,
  extractParentFixReceipts,
  type ParentFixReceipt,
  type SupervisorAction,
  type SupervisorRunState,
} from "./runSupervisorPolicy.ts";

export class RunSupervisor extends Context.Service<
  RunSupervisor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/RunSupervisor") {}

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const PARENT_RECEIPT_TTL_MS = 15_000;
const SILENT_COMMAND_SWEEP_INTERVAL = Duration.seconds(60);
const MAX_TRACKED_THREADS = 256;

const envFlag = (name: string): boolean => process.env[name] === "1";
const markSupervisorActive = (): void => {
  process.env.T3CODE_RUN_SUPERVISOR_ACTIVE = "1";
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Optional so test layers without settings keep the default (enabled) behavior.
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const labEnabled = Effect.fnUntraced(function* () {
    if (settingsOption._tag === "None") return true;
    const settings = yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null));
    return settings === null ? true : isJonLabEnabled(settings.jonLabsEnabled, "run-supervisor");
  });

  const statesByThread = new Map<ThreadId, SupervisorRunState>();
  const seenItemTerminal = new Map<ThreadId, Set<string>>();
  const activeCommandsByThread = new Map<
    ThreadId,
    Map<
      string,
      {
        readonly itemId: string;
        readonly runId: RunId | null;
        readonly input: string;
        readonly lastUpdatedMs: number;
      }
    >
  >();
  const parentReceiptCache = new Map<
    ThreadId,
    { readonly fetchedAtMs: number; readonly receipts: ReadonlyArray<ParentFixReceipt> }
  >();

  const isDisabled = () => envFlag("T3CODE_RUN_SUPERVISOR_OFF");
  const isShadowMode = () => envFlag("T3CODE_RUN_SUPERVISOR_SHADOW");

  const evictIfOversized = () => {
    while (statesByThread.size > MAX_TRACKED_THREADS) {
      const oldest = statesByThread.keys().next().value;
      if (oldest === undefined) break;
      statesByThread.delete(oldest);
      seenItemTerminal.delete(oldest);
      activeCommandsByThread.delete(oldest);
    }
  };

  const loadParentReceipts = Effect.fnUntraced(function* (parentThreadId: ThreadId | null) {
    if (parentThreadId === null) return [] as ReadonlyArray<ParentFixReceipt>;
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = parentReceiptCache.get(parentThreadId);
    if (cached !== undefined && nowMs - cached.fetchedAtMs < PARENT_RECEIPT_TTL_MS) {
      return cached.receipts;
    }
    const records = yield* projections
      .getThreadRecords(parentThreadId, ["messages"], { messageRoles: ["assistant"] })
      .pipe(Effect.orElseSucceed(() => null));
    const receipts =
      records === null
        ? []
        : extractParentFixReceipts(
            records.messages.slice(-40).map((m) => ({
              occurredAt: DateTime.formatIso(m.createdAt),
              text: m.text,
            })),
          );
    parentReceiptCache.set(parentThreadId, { fetchedAtMs: nowMs, receipts });
    return receipts;
  });

  const ensureState = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId | null) {
    const existing = statesByThread.get(threadId);
    if (existing !== undefined) return existing;

    const thread = yield* projections.getThread(threadId).pipe(Effect.orElseSucceed(() => null));
    if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) {
      return null;
    }

    const parentThreadId = thread.lineage.parentThreadId;
    const isDelegate =
      threadId.startsWith("thread:delegated-task:") ||
      thread.lineage.relationshipToParent === "subagent";

    // Pull initial brief/prompt lazily once per tracked thread so DO-NOT-EDIT scope is known.
    let initialPrompt = "";
    if (isDelegate) {
      const firstUsers = yield* projections
        .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
        .pipe(Effect.orElseSucceed(() => null));
      initialPrompt = firstUsers?.messages[0]?.text ?? "";
    }

    const created = createSupervisorRunState({
      threadId,
      runId,
      isDelegate,
      parentThreadId,
      promptText: initialPrompt,
    });
    statesByThread.set(threadId, created);
    evictIfOversized();
    return created;
  });

  const dispatchAction = Effect.fnUntraced(function* (
    state: SupervisorRunState,
    action: SupervisorAction,
    activeRunId: RunId | null,
  ) {
    if (isShadowMode()) {
      yield* Effect.logInfo("RunSupervisor shadow decision", {
        threadId: state.threadId,
        kind: action.kind,
        reasonCode: action.reasonCode,
        evidence: action.evidence,
      });
      return;
    }

    const records = yield* projections
      .getThreadRecords(state.threadId as ThreadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    if (
      records === null ||
      records.thread.archivedAt !== null ||
      records.thread.deletedAt !== null
    ) {
      return;
    }

    const activeRun = records.runs
      .filter((r) => ACTIVE_RUN_STATUSES.has(r.status))
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
    const targetRunId = activeRun?.id ?? activeRunId;
    const receiptSuffix = `${targetRunId ?? "run"}:${action.dedupeKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)}`;

    if (action.kind === "steer_thread") {
      if (targetRunId === null) return;
      yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(
            `server:run-supervisor-steer:${state.threadId}:${receiptSuffix}`,
          ),
          threadId: state.threadId as ThreadId,
          messageId: MessageId.make(
            `message:run-supervisor-steer:${state.threadId}:${receiptSuffix}`,
          ),
          text: action.message,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId },
          deliveryIntent: "auto",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("RunSupervisor steer dispatch failed", {
              threadId: state.threadId,
              reasonCode: action.reasonCode,
              cause,
            }),
          ),
        );
      return;
    }

    if (action.kind === "escalate_parent" && state.parentThreadId !== null) {
      const parentThreadId = state.parentThreadId as ThreadId;
      const parent = yield* projections
        .getThread(parentThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parent === null || parent.archivedAt !== null || parent.deletedAt !== null) return;

      yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(
            `server:run-supervisor-escalate:${parentThreadId}:${receiptSuffix}`,
          ),
          threadId: parentThreadId,
          messageId: MessageId.make(
            `message:run-supervisor-escalate:${parentThreadId}:${receiptSuffix}`,
          ),
          text: action.message,
          notification: {
            source: {
              kind: "delegated_task",
              taskIds: [],
              childThreadId: state.threadId as ThreadId,
            },
            outcome: "updated",
            summary: `Delegated child stuck repeating ${action.evidence.slice(0, 80)}`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("RunSupervisor parent escalation failed", {
              parentThreadId,
              childThreadId: state.threadId,
              cause,
            }),
          ),
        );
    }
  });

  const handleTurnItem = Effect.fnUntraced(function* (
    threadId: ThreadId,
    item: OrchestrationV2TurnItem,
    occurredAtIso: string,
  ) {
    // Ignore streaming partial deltas; act once each item settles so outputs/text are complete.
    if ((item.type === "assistant_message" || item.type === "reasoning") && item.streaming) {
      return;
    }
    if (item.type === "command_execution") {
      const nowMs = yield* Clock.currentTimeMillis;
      if (item.status !== "completed" && item.status !== "failed") {
        let active = activeCommandsByThread.get(threadId);
        if (active === undefined) {
          active = new Map();
          activeCommandsByThread.set(threadId, active);
        }
        active.set(item.id, {
          itemId: item.id,
          runId: item.runId,
          input: item.input,
          lastUpdatedMs: nowMs,
        });
        yield* ensureState(threadId, item.runId);
        return;
      }
      activeCommandsByThread.get(threadId)?.delete(item.id);
    }

    let seen = seenItemTerminal.get(threadId);
    if (seen === undefined) {
      seen = new Set();
      seenItemTerminal.set(threadId, seen);
    }
    const itemKey = `${item.id}:${item.status}`;
    if (seen.has(itemKey)) return;
    seen.add(itemKey);
    if (seen.size > 400) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }

    const state = yield* ensureState(threadId, item.runId);
    if (state === null) return;

    if (item.type === "user_message") {
      // Never treat our own supervisor steers as resetting failure state.
      if (item.messageId.startsWith("message:run-supervisor-")) return;
      if (state.scope.excludedPaths.length === 0 && state.scope.ownedPaths.length === 0) {
        evaluateSupervisorEvent(state, { type: "init_scope", promptText: item.text });
      } else {
        evaluateSupervisorEvent(state, { type: "new_turn", runId: item.runId });
      }
      return;
    }

    if (item.type === "file_change") {
      evaluateSupervisorEvent(state, { type: "file_change", fileName: item.fileName });
      return;
    }

    if (item.type === "dynamic_tool") {
      const action = evaluateSupervisorEvent(state, {
        type: "dynamic_tool",
        toolName: item.toolName ?? "",
        input: item.input,
        occurredAt: occurredAtIso,
      });
      if (action !== null) {
        yield* dispatchAction(state, action, item.runId);
      }
      return;
    }

    if (item.type === "assistant_message" || item.type === "reasoning") {
      const action = evaluateSupervisorEvent(state, {
        type: "agent_text",
        text: item.text,
        occurredAt: occurredAtIso,
      });
      if (action !== null) {
        yield* dispatchAction(state, action, item.runId);
      }
      return;
    }

    if (item.type === "command_execution") {
      let output = item.output ?? "";
      if (item.outputOmitted === true) {
        const full = yield* projections
          .getTurnItem({ threadId, itemId: item.id })
          .pipe(Effect.orElseSucceed(() => null));
        if (full !== null && full.type === "command_execution") {
          output = full.output ?? output;
        }
      }
      const parentReceipts = state.isDelegate
        ? yield* loadParentReceipts(state.parentThreadId as ThreadId | null)
        : [];
      const action = evaluateSupervisorEvent(
        state,
        {
          type: "command_execution",
          input: item.input,
          output,
          exitCode: item.exitCode ?? null,
          ...(item.outputIndicatesFailure === undefined
            ? {}
            : { outputIndicatesFailure: item.outputIndicatesFailure }),
          occurredAt: occurredAtIso,
        },
        parentReceipts,
      );
      if (action !== null) {
        yield* dispatchAction(state, action, item.runId);
      }
    }
  });

  const handle: RunSupervisor["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    if (isDisabled() || !(yield* labEnabled())) return;

    if (event.type === "run.updated") {
      if (TERMINAL_RUN_STATUSES.has(event.payload.status)) {
        activeCommandsByThread.delete(event.threadId);
        // Evict state for finished delegated threads; keep main threads lightweight across turns.
        const existing = statesByThread.get(event.threadId);
        if (existing?.isDelegate) {
          statesByThread.delete(event.threadId);
          seenItemTerminal.delete(event.threadId);
        }
      }
      return;
    }

    if (event.type === "turn-item.updated") {
      yield* handleTurnItem(event.threadId, event.payload, DateTime.formatIso(event.occurredAt));
    }
  });

  const start: RunSupervisor["Service"]["start"] = Effect.fn("RunSupervisor.start")(function* () {
    if (!isDisabled()) {
      markSupervisorActive();
    }
    const perThread = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "turn-item.updated" || event.type === "run.updated"
          ? perThread.run(event.threadId, handle(event)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("RunSupervisor failed to handle domain event", {
                  threadId: event.threadId,
                  eventType: event.type,
                  cause,
                }),
              ),
            )
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("RunSupervisor domain event stream failed", { cause }),
        ),
      ),
    );
    const sweepSilentCommands = Effect.gen(function* () {
      if (isDisabled() || !(yield* labEnabled()) || activeCommandsByThread.size === 0) return;
      const nowMs = yield* Clock.currentTimeMillis;
      for (const [threadId, cmds] of activeCommandsByThread) {
        const state = statesByThread.get(threadId);
        if (state === undefined) continue;
        for (const cmd of cmds.values()) {
          const action = evaluateSilentCommandHang(state, {
            itemId: cmd.itemId,
            input: cmd.input,
            silentMs: nowMs - cmd.lastUpdatedMs,
          });
          if (action !== null) {
            yield* perThread.run(threadId, dispatchAction(state, action, cmd.runId));
          }
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("RunSupervisor silent-command sweep failed", { cause }),
      ),
    );
    yield* forkParked(
      sweepSilentCommands.pipe(Effect.repeat(Schedule.spaced(SILENT_COMMAND_SWEEP_INTERVAL))),
    );
  });

  return { start, handle } satisfies RunSupervisor["Service"];
});

export const layer = Layer.effect(RunSupervisor, make);
