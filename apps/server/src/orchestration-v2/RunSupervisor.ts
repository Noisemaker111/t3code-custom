import {
  isJonLabEnabled,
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
  evaluateSilentCommandDuration,
  evaluateSupervisorEvent,
  type SupervisorObservation,
  type SupervisorRunState,
} from "./runSupervisorPolicy.ts";

/**
 * Observation-only reactor for deterministic run facts (poll counts, repeated
 * failing commands with no intervening edit, and silent command durations).
 * Never injects messages, steers threads, or escalates to parent threads.
 */
export class RunSupervisor extends Context.Service<
  RunSupervisor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/RunSupervisor") {}

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);
const SILENT_COMMAND_SWEEP_INTERVAL = Duration.seconds(60);
const MAX_TRACKED_THREADS = 256;

const envFlag = (name: string): boolean => process.env[name] === "1";

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const labEnabled = Effect.fnUntraced(function* () {
    if (settingsOption._tag === "None") return false;
    const settings = yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null));
    return settings === null ? false : isJonLabEnabled(settings.jonLabsEnabled, "run-supervisor");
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

  const isDisabled = () => envFlag("T3CODE_RUN_SUPERVISOR_OFF");

  const evictIfOversized = () => {
    while (statesByThread.size > MAX_TRACKED_THREADS) {
      const oldest = statesByThread.keys().next().value;
      if (oldest === undefined) break;
      statesByThread.delete(oldest);
      seenItemTerminal.delete(oldest);
      activeCommandsByThread.delete(oldest);
    }
  };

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

    const created = createSupervisorRunState({
      threadId,
      runId,
      isDelegate,
      parentThreadId,
    });
    statesByThread.set(threadId, created);
    evictIfOversized();
    return created;
  });

  const recordObservation = Effect.fnUntraced(function* (
    state: SupervisorRunState,
    observation: SupervisorObservation,
  ) {
    yield* Effect.logInfo("RunSupervisor observation", {
      threadId: state.threadId,
      parentThreadId: state.parentThreadId,
      isDelegate: state.isDelegate,
      factCode: observation.factCode,
      count: observation.count,
      ownedEditEpoch: observation.ownedEditEpoch,
      editedFileCount: observation.editedFileCount,
      ...(observation.silentMs === undefined ? {} : { silentMs: observation.silentMs }),
      ...(observation.exitCode === undefined ? {} : { exitCode: observation.exitCode }),
      evidence: observation.evidence,
    });
  });

  const handleTurnItem = Effect.fnUntraced(function* (
    threadId: ThreadId,
    item: OrchestrationV2TurnItem,
    occurredAtIso: string,
  ) {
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
      evaluateSupervisorEvent(state, { type: "new_turn", runId: item.runId });
      return;
    }

    if (item.type === "file_change") {
      evaluateSupervisorEvent(state, { type: "file_change", fileName: item.fileName });
      return;
    }

    if (item.type === "dynamic_tool") {
      const observation = evaluateSupervisorEvent(state, {
        type: "dynamic_tool",
        toolName: item.toolName ?? "",
        input: item.input,
        occurredAt: occurredAtIso,
      });
      if (observation !== null) {
        yield* recordObservation(state, observation);
      }
      return;
    }

    if (item.type === "command_execution") {
      const observation = evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: item.input,
        output: item.output ?? "",
        exitCode: item.exitCode ?? null,
        ...(item.outputIndicatesFailure === undefined
          ? {}
          : { outputIndicatesFailure: item.outputIndicatesFailure }),
        occurredAt: occurredAtIso,
      });
      if (observation !== null) {
        yield* recordObservation(state, observation);
      }
    }
  });

  const handle: RunSupervisor["Service"]["handle"] = Effect.fnUntraced(function* (event) {
    if (isDisabled() || !(yield* labEnabled())) return;

    if (event.type === "run.updated") {
      if (TERMINAL_RUN_STATUSES.has(event.payload.status)) {
        activeCommandsByThread.delete(event.threadId);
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
    const perThread = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "turn-item.updated" || event.type === "run.updated"
          ? perThread.run(event.threadId, handle(event)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("RunSupervisor failed to observe domain event", {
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
          const observation = evaluateSilentCommandDuration(state, {
            itemId: cmd.itemId,
            input: cmd.input,
            silentMs: nowMs - cmd.lastUpdatedMs,
          });
          if (observation !== null) {
            yield* recordObservation(state, observation);
          }
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("RunSupervisor silent-command observation sweep failed", { cause }),
      ),
    );
    yield* forkParked(
      sweepSilentCommands.pipe(Effect.repeat(Schedule.spaced(SILENT_COMMAND_SWEEP_INTERVAL))),
    );
  });

  return { start, handle } satisfies RunSupervisor["Service"];
});

export const layer = Layer.effect(RunSupervisor, make);
