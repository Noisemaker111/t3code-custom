import { CommandId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunSupervisor from "./RunSupervisor.ts";
import {
  createSupervisorRunState,
  evaluateSilentCommandDuration,
  evaluateSupervisorEvent,
  SILENT_COMMAND_THRESHOLD_MS,
} from "./runSupervisorPolicy.ts";

describe("runSupervisorPolicy (observation-only deterministic facts)", () => {
  it("emits failure_repeated on identical failing command without intervening edit", () => {
    const state = createSupervisorRunState({
      threadId: "thread-1",
      isDelegate: true,
      parentThreadId: "parent-1",
    });

    const first = evaluateSupervisorEvent(state, {
      type: "command_execution",
      input: "cargo test -p app --test broken",
      output: "failed",
      exitCode: 101,
      occurredAt: "2026-12-20T12:00:00Z",
    });
    expect(first).toBeNull();

    const second = evaluateSupervisorEvent(state, {
      type: "command_execution",
      input: "cargo test -p app --test broken",
      output: "failed",
      exitCode: 101,
      occurredAt: "2026-12-20T12:00:10Z",
    });
    expect(second?.kind).toBe("observe");
    expect(second?.factCode).toBe("failure_repeated");
    expect(second?.count).toBe(2);
    expect(second?.exitCode).toBe(101);

    // Deduplicated within the same edit epoch
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "cargo test -p app --test broken",
        output: "failed",
        exitCode: 101,
        occurredAt: "2026-12-20T12:00:20Z",
      }),
    ).toBeNull();
  });

  it("resets repeat counters after a non-temp file edit", () => {
    const state = createSupervisorRunState({ threadId: "thread-2" });
    evaluateSupervisorEvent(state, {
      type: "command_execution",
      input: "bun test",
      output: "fail",
      exitCode: 1,
      occurredAt: "2026-12-20T12:00:00Z",
    });
    evaluateSupervisorEvent(state, { type: "file_change", fileName: "src/app.ts" });
    expect(state.ownedEditEpoch).toBe(1);
    expect(state.editedFiles.has("src/app.ts")).toBe(true);

    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "bun test",
        output: "fail",
        exitCode: 1,
        occurredAt: "2026-12-20T12:00:05Z",
      }),
    ).toBeNull();
  });

  it("emits poll_repeated on repeated status polls without intervening edit", () => {
    const state = createSupervisorRunState({ threadId: "thread-3" });
    const ev = {
      type: "dynamic_tool" as const,
      toolName: "task_status",
      input: { taskId: "task-9" },
      occurredAt: "2026-12-20T12:00:00Z",
    };
    expect(evaluateSupervisorEvent(state, ev)).toBeNull();
    const obs = evaluateSupervisorEvent(state, ev);
    expect(obs?.kind).toBe("observe");
    expect(obs?.factCode).toBe("poll_repeated");
    expect(obs?.count).toBe(2);
  });

  it("emits silent_command_duration once a command exceeds the threshold", () => {
    const state = createSupervisorRunState({ threadId: "thread-4" });
    expect(
      evaluateSilentCommandDuration(state, {
        itemId: "cmd-1",
        input: "some-probe",
        silentMs: SILENT_COMMAND_THRESHOLD_MS - 1_000,
      }),
    ).toBeNull();
    const obs = evaluateSilentCommandDuration(state, {
      itemId: "cmd-1",
      input: "some-probe",
      silentMs: SILENT_COMMAND_THRESHOLD_MS + 60_000,
    });
    expect(obs?.kind).toBe("observe");
    expect(obs?.factCode).toBe("silent_command_duration");
    expect(
      evaluateSilentCommandDuration(state, {
        itemId: "cmd-1",
        input: "some-probe",
        silentMs: SILENT_COMMAND_THRESHOLD_MS * 2,
      }),
    ).toBeNull();
  });
});

describe("RunSupervisor Effect observer", () => {
  it.effect("never dispatches steers or parent escalations even when enabled", () =>
    Effect.gen(function* () {
      const dispatched: unknown[] = [];
      const childId = ThreadId.make("thread:delegated-task:child-1");
      const parentId = ThreadId.make("thread:project:parent-1");
      const runId = RunId.make("run:child-1:1");
      const now = DateTime.makeUnsafe("2026-12-20T19:00:00.000Z");

      const fakeOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
        dispatch: (cmd: unknown) =>
          Effect.sync(() => {
            dispatched.push(cmd);
          }),
        streamDomainEvents: Stream.empty,
      } as any);

      const fakeProjections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getThread: (id: ThreadId) =>
          Effect.succeed({
            id,
            archivedAt: null,
            deletedAt: null,
            activeRunId: id === childId ? runId : null,
            lineage:
              id === childId
                ? { parentThreadId: parentId, relationshipToParent: "subagent" }
                : { parentThreadId: null, relationshipToParent: "top" },
          }),
        getThreadRecords: () => Effect.succeed(null),
        getTurnItem: () => Effect.succeed(null),
      } as any);

      const fakeSettings = Layer.succeed(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({ jonLabsEnabled: { "run-supervisor": true } }),
      } as any);

      const supervisor = yield* RunSupervisor.RunSupervisor.pipe(
        Effect.provide(
          RunSupervisor.layer.pipe(
            Layer.provide(Layer.mergeAll(fakeOrchestrator, fakeProjections, fakeSettings)),
          ),
        ),
      );

      const mkCmdEvent = (n: number) =>
        ({
          type: "turn-item.updated",
          eventId: `evt-${n}`,
          commandId: CommandId.make(`cmd-${n}`),
          threadId: childId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item-${n}`),
            threadId: childId,
            runId,
            nodeId: NodeId.make(`node-${n}`),
            ordinal: n,
            status: "failed",
            type: "command_execution",
            input: "cargo test -p app --test broken",
            output: "assertion failed",
            exitCode: 101,
          },
        }) as unknown as Parameters<typeof supervisor.handle>[0];

      yield* supervisor.handle(mkCmdEvent(1));
      yield* supervisor.handle(mkCmdEvent(2));
      yield* supervisor.handle(mkCmdEvent(3));

      expect(dispatched).toHaveLength(0);
    }),
  );
});
