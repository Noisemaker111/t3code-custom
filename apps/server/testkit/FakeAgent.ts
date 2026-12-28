import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { makeProviderSession } from "./PersistenceFixtures.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
export const threadId = ThreadId.make("thread:fake-agent");

/** One turn the server gave the fake agent, and the ways to end it. */
export interface FakeTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly nativeThreadId: string | null | undefined;
  readonly complete: Effect.Effect<void>;
  readonly fail: (
    failure: OrchestrationV2ProviderFailure,
    options?: { readonly promptDropped?: true },
  ) => Effect.Effect<void>;
}

/**
 * An agent that does nothing by itself: the test takes each turn it is given and says how it ends.
 * With `perThread`, each thread has a process of its own, as threads in boxes do, and `opening`
 * says how long that process takes to start.
 */
export const makeWith = Effect.fnUntraced(function* (options: {
  readonly perThread: boolean;
  readonly opening?: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const turns = yield* Queue.unbounded<FakeTurn>();
  const steers = yield* Queue.unbounded<string>();
  const ended = yield* Queue.unbounded<void>();
  /** What it left running in the background, which ends with its process. */
  const left: { waits: ReadonlyArray<ProviderAdapter.ProviderAdapterPendingWait> } = { waits: [] };
  /** Closed, a new process waits to start, as one does whose thread stands in the line for a box. */
  const room = yield* Latch.make(true);
  const capabilities = {
    ...CodexProviderCapabilities,
    sessions: {
      ...CodexProviderCapabilities.sessions,
      supportsMultipleProviderThreadsPerSession: !options.perThread,
    },
  };
  const openSession = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
  }) {
    yield* room.await;
    if (options.opening) yield* options.opening(input.threadId);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.offer(ended, undefined));
    let interrupt: Effect.Effect<void> = Effect.void;
    const startTurn = Effect.fnUntraced(function* (turn: ProviderAdapter.ProviderAdapterTurnInput) {
      const providerTurnId = ProviderTurnId.make(`turn:${turn.attemptId}`);
      const startedAt = yield* DateTime.now;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        threadId: turn.threadId,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: turn.providerThread.id,
          nodeId: turn.rootNodeId,
          runAttemptId: turn.attemptId,
          nativeTurnRef: { driver, nativeId: providerTurnId, strength: "strong" },
          ordinal: turn.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        },
      });
      const terminal = {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        threadDisposition: "reusable",
      } as const;
      interrupt = Effect.asVoid(
        Queue.offer(events, { ...terminal, status: "interrupted", failure: null }),
      );
      yield* Queue.offer(turns, {
        input: turn,
        nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId,
        complete: Effect.asVoid(
          Queue.offer(events, { ...terminal, status: "completed", failure: null }),
        ),
        fail: (failure, options) =>
          Effect.asVoid(
            Queue.offer(events, {
              ...terminal,
              ...options,
              status: "failed",
              failure,
              failureItemOrdinal: turn.providerTurnOrdinal * 100 + 1,
            }),
          ),
      });
    });
    const unused = () => Effect.die(new Error("the fake agent does not do this"));
    return {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: makeProviderSession(input.providerSessionId, yield* DateTime.now, {
        status: "ready",
        capabilities,
      }),
      events: Stream.fromQueue(events),
      backgroundTasksEndWithProcess: true,
      hasPendingBackgroundWork: Effect.sync(() => left.waits.length > 0),
      pendingWaits: Effect.sync(() => left.waits),
      ensureThread: Effect.fnUntraced(function* (thread) {
        const now = yield* DateTime.now;
        return {
          id: ProviderThreadId.make(`provider:${thread.threadId}`),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: input.providerSessionId,
          appThreadId: thread.threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: `native:${thread.threadId}`, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
      }),
      resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
      startTurn,
      resumeTurn: (turn) => startTurn(ProviderAdapter.resumeTurnInput(turn)),
      steerTurn: ({ message }) => Effect.asVoid(Queue.offer(steers, message.text)),
      interruptTurn: () => Effect.suspend(() => interrupt),
      unloadThread: () => Effect.void,
      respondToRuntimeRequest: () => Effect.void,
      readThreadSnapshot: unused,
      rollbackThread: unused,
      forkThread: unused,
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
  });
  return {
    left,
    room,
    /** The next end of its process. */
    ended: Queue.take(ended),
    /** The next turn the server starts. */
    next: Queue.take(turns),
    /** The next message that joins the turn it is in. */
    steered: Queue.take(steers),
    registry: ProviderAdapterRegistry.layerFromAdapters([
      ProviderAdapter.ProviderAdapter.of({
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession,
      }),
    ]),
  };
});

export const make = makeWith({ perThread: false });

/** The real orchestrator, database and effect worker around a fake agent. */
export const layer = (
  registry: Effect.Success<typeof make>["registry"],
  options: ProviderReplayHarness.ProviderReplayLayerOptions = {},
) => ProviderReplayHarness.layerWithRegistry({ name: "fake-agent" }, registry, options);

export const createThread = (
  change: Partial<Extract<OrchestrationV2Command, { type: "thread.create" }>> = {},
) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:fake-agent:create"),
      threadId,
      projectId: ProjectId.make("project:fake-agent"),
      title: "Fake agent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...change,
    }),
  );

export const send = (
  text: string,
  change: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = {},
) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:fake-agent:${text}`),
      threadId,
      messageId: MessageId.make(`message:fake-agent:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      ...change,
    }),
  );

/** Waits until the thread looks as asked, for at most ten seconds. */
export const until = <A>(
  what: string,
  look: (
    projection: Effect.Success<
      ReturnType<Orchestrator.OrchestratorV2["Service"]["getThreadProjection"]>
    >,
  ) => A | undefined | false,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (let waited = 0; waited < 400; waited += 1) {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const found = look(projection);
      if (found !== undefined && found !== false) return found;
      yield* Effect.sleep("25 millis");
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    return yield* Effect.die(
      new Error(
        `${what} did not happen; the runs are ${runs.map((run) => `${run.status}${run.queueHeld ? " (held)" : ""}`).join(", ")}`,
      ),
    );
  });
