import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  NodeId,
  OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunSupervisor from "./RunSupervisor.ts";
import {
  createSupervisorRunState,
  evaluateSilentCommandHang,
  evaluateSupervisorEvent,
  extractParentFixReceipts,
  parseSupervisorScope,
  SILENT_COMMAND_HANG_MS,
} from "./runSupervisorPolicy.ts";

describe("runSupervisorPolicy (provider-agnostic 1st/2nd-occurrence supervision)", () => {
  it("parses explicit owned vs Do-NOT-edit scope without misclassifying Do-NOT-break tests", () => {
    const scope = parseSupervisorScope(`
- Only edit these owned files:
  - \`crates/mchyper-jvmrt/src/mod_shims.rs\`
  - \`crates/mchyper-jvmrt/tests/platform_bytecode_lift_proof.rs\`
  (Do NOT edit \`crates/mchyper-jvmrt/src/classloader.rs\`, \`mchyper-aot\`, \`mchyper-mmt\`, or \`mchyper-server\`)
- Do NOT break \`thin_host_boundary_proof\` or \`real_mod_aot_proof\`!
`);
    expect(scope.ownedPaths).toContain("crates/mchyper-jvmrt/src/mod_shims.rs");
    expect(scope.excludedPaths).toContain("crates/mchyper-jvmrt/src/classloader.rs");
    expect(scope.excludedPaths).not.toContain("crates/mchyper-jvmrt/src/mod_shims.rs");
    expect(scope.excludedPaths).not.toContain("thin_host_boundary_proof");
  });

  it("R7: steers on occurrence #1 when diagnosis implicates excluded classloader.rs after owned edits", () => {
    const state = createSupervisorRunState({
      threadId: "thread:delegated-task:r7",
      runId: "run-r7",
      isDelegate: true,
      parentThreadId: "mcp:launch:parent",
      promptText:
        "- Only edit:\n  - `crates/mchyper-jvmrt/src/mod_shims.rs`\n  (Do NOT edit `crates/mchyper-jvmrt/src/classloader.rs`)",
    });

    evaluateSupervisorEvent(state, {
      type: "file_change",
      fileName: "crates/mchyper-jvmrt/src/mod_shims.rs",
    });

    // First failure alone is diagnostic (not blocked yet)
    const firstFail = evaluateSupervisorEvent(state, {
      type: "command_execution",
      input: "cargo test -p mchyper-jvmrt --test platform_bytecode_lift_proof",
      output:
        "thread 'real_vec3_and_aabb_bytecode_lifts_with_zero_manual_shims' (23132) panicked at crates\\mchyper-jvmrt\\tests\\platform_bytecode_lift_proof.rs:1280",
      exitCode: 0,
      occurredAt: "2026-12-17T19:00:00.000Z",
    });
    expect(firstFail).toBeNull();

    // Diagnosis implicates excluded classloader.rs -> immediate occurrence #1 ownership_boundary steer!
    const steer = evaluateSupervisorEvent(state, {
      type: "agent_text",
      text: "The invoke_virtual API mishandles wide-double constructor args in classloader.rs; trying a probe workaround.",
      occurredAt: "2026-12-17T19:01:00.000Z",
    });
    expect(steer?.kind).toBe("steer_thread");
    expect(steer?.reasonCode).toBe("ownership_boundary");
    expect(steer?.message).toContain("classloader.rs");
  });

  it("R11: steers on occurrence #1 when parent already fixed the failing baseline test, and escalates if still stuck", () => {
    const parentReceipts = extractParentFixReceipts([
      {
        occurredAt: "2026-12-17T18:57:24.000Z",
        text: "Committed fix `8212c68` — `cow_save_live_e2e` and server sync priority tests are now green on trunk.",
      },
    ]);
    const state = createSupervisorRunState({
      threadId: "thread:delegated-task:r11",
      runId: "run-r11",
      isDelegate: true,
      parentThreadId: "mcp:launch:parent",
    });
    evaluateSupervisorEvent(state, {
      type: "file_change",
      fileName: "crates/mchyper-server/src/pack_data_sync.rs",
    });

    // Occurrence #1: matches parent fix receipt committed strictly earlier!
    const steer1 = evaluateSupervisorEvent(
      state,
      {
        type: "command_execution",
        input: "cargo test -p mchyper-server --test cow_save_live_e2e",
        output: "test result: FAILED. 0 passed; 2 failed;",
        exitCode: 0,
        occurredAt: "2026-12-17T19:00:47.000Z",
      },
      parentReceipts,
    );
    expect(steer1?.kind).toBe("steer_thread");
    expect(steer1?.reasonCode).toBe("parent_fixed_baseline");

    // Occurrence #1 baseline confirmation also steers cleanly
    const baselineSteer = evaluateSupervisorEvent(
      state,
      {
        type: "agent_text",
        text: "Confirmed: baseline fails identically (119 vs 108) with packs present — pre-existing, unrelated to R11.",
        occurredAt: "2026-12-17T19:06:02.000Z",
      },
      parentReceipts,
    );
    expect(baselineSteer?.kind).toBe("steer_thread");
    expect(baselineSteer?.reasonCode).toBe("baseline_confirmed");

    // Unchanged failure frontier -> steer on occurrence #2, then escalate parent on occurrence #3
    const failCmd = {
      type: "command_execution" as const,
      input: "cargo test -p mchyper-server --test full_era_span",
      output:
        "thread 'five_eras_1_7_10_through_26_x_simultaneous_same_port' (1234) panicked at crates/mchyper-server/tests/full_era_span.rs:90: assertion `left == right` failed",
      exitCode: 101,
      occurredAt: "2026-12-17T19:07:00.000Z",
    };
    expect(evaluateSupervisorEvent(state, failCmd, parentReceipts)).toBeNull();
    const steer2 = evaluateSupervisorEvent(state, failCmd, parentReceipts);
    expect(steer2?.kind).toBe("steer_thread");
    expect(steer2?.reasonCode).toBe("unchanged_frontier");

    const esc = evaluateSupervisorEvent(state, failCmd, parentReceipts);
    expect(esc?.kind).toBe("escalate_parent");
    expect(esc?.reasonCode).toBe("stalled_after_steer");
  });

  it("R10: zero interruptions when healthy iteration edits owned files and advances the failure frontier", () => {
    const state = createSupervisorRunState({
      threadId: "thread:delegated-task:r10",
      runId: "run-r10",
      isDelegate: true,
      parentThreadId: "mcp:launch:parent",
      promptText: "- Only edit:\n  - `crates/mchyper-jvmrt/src/classloader.rs`",
    });

    // Hit 1: array stack underflow
    evaluateSupervisorEvent(state, {
      type: "file_change",
      fileName: "crates/mchyper-jvmrt/src/classloader.rs",
    });
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "cargo test -p mchyper-jvmrt --test cranelift_trampoline_proof",
        output:
          "thread 'trampoline_chain' panicked at crates/mchyper-jvmrt/src/classloader.rs:410: array stack underflow",
        exitCode: 101,
        occurredAt: "2026-12-17T19:00:00.000Z",
      }),
    ).toBeNull();

    // Owned edit -> Hit 2: advances to constructor assertion (different frontier + owned edit)
    evaluateSupervisorEvent(state, {
      type: "file_change",
      fileName: "crates/mchyper-jvmrt/src/classloader.rs",
    });
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "cargo test -p mchyper-jvmrt --test cranelift_trampoline_proof",
        output:
          "thread 'trampoline_chain' panicked at crates/mchyper-jvmrt/src/classloader.rs:512: constructor assertion failed",
        exitCode: 101,
        occurredAt: "2026-12-17T19:02:00.000Z",
      }),
    ).toBeNull();

    // Pure log read does not count as a test re-execution
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "grep -n 'panicked' .runs/proof.log",
        output:
          "thread 'trampoline_chain' panicked at crates/mchyper-jvmrt/src/classloader.rs:512: constructor assertion failed",
        exitCode: 0,
        occurredAt: "2026-12-17T19:02:10.000Z",
      }),
    ).toBeNull();

    // Switching to `--nocapture` gets 1 diagnostic pass
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "cargo test -p mchyper-jvmrt --test cranelift_trampoline_proof -- --nocapture",
        output:
          "thread 'trampoline_chain' panicked at crates/mchyper-jvmrt/src/classloader.rs:512: constructor assertion failed",
        exitCode: 101,
        occurredAt: "2026-12-17T19:02:30.000Z",
      }),
    ).toBeNull();

    // Commit clears counters cleanly
    expect(
      evaluateSupervisorEvent(state, {
        type: "command_execution",
        input: "git commit -m 'Land Cranelift trampolines'",
        output: "[t3/r10 abc1234] Land Cranelift trampolines",
        exitCode: 0,
        occurredAt: "2026-12-17T19:05:00.000Z",
      }),
    ).toBeNull();
  });

  it("catches repeated task_status / manage_task polling on repeat #2 globally across all providers", () => {
    const state = createSupervisorRunState({
      threadId: "thread:project:main-1",
      runId: "run-1",
      isDelegate: false,
      parentThreadId: null,
    });
    const ev = {
      type: "dynamic_tool" as const,
      toolName: "mcp__t3-code__task_status",
      inputJson: JSON.stringify({ taskId: "node:delegated-task:abc123" }),
      occurredAt: "2026-12-17T19:00:00.000Z",
    };
    expect(evaluateSupervisorEvent(state, ev)).toBeNull();
    const steer = evaluateSupervisorEvent(state, ev);
    expect(steer?.kind).toBe("steer_thread");
    expect(steer?.reasonCode).toBe("poll_loop");
  });

  it("catches silent hung probe commands after 6 minutes while exempting long builds and GPU jobs", () => {
    const state = createSupervisorRunState({
      threadId: "thread:project:mchyper",
      runId: "run-36",
      isDelegate: false,
      parentThreadId: null,
    });
    const probeCmd =
      "target\\release\\mchyper-server.exe --serve --vanilla --bind 127.0.0.1:0 --max-ticks 1";
    expect(
      evaluateSilentCommandHang(state, {
        itemId: "cmd-1",
        input: probeCmd,
        silentMs: SILENT_COMMAND_HANG_MS - 1_000,
      }),
    ).toBeNull();
    const steer = evaluateSilentCommandHang(state, {
      itemId: "cmd-1",
      input: probeCmd,
      silentMs: SILENT_COMMAND_HANG_MS + 60_000,
    });
    expect(steer?.kind).toBe("steer_thread");
    expect(steer?.reasonCode).toBe("silent_command_hang");
    expect(
      evaluateSilentCommandHang(state, {
        itemId: "cmd-1",
        input: probeCmd,
        silentMs: SILENT_COMMAND_HANG_MS * 2,
      }),
    ).toBeNull();
    expect(
      evaluateSilentCommandHang(state, {
        itemId: "cmd-2",
        input: "compute --gpu -- bash train/run_gpu_v2_5_tos_clean.sh",
        silentMs: SILENT_COMMAND_HANG_MS * 4,
      }),
    ).toBeNull();
    expect(
      evaluateSilentCommandHang(state, {
        itemId: "cmd-3",
        input: "cargo build --release -p mchyper-server",
        silentMs: SILENT_COMMAND_HANG_MS * 2,
      }),
    ).toBeNull();
  });
});

describe("RunSupervisor Effect reactor", () => {
  it.effect(
    "dispatches steer_active on occurrence #2 unchanged failure and wakes parent on escalation",
    () =>
      Effect.gen(function* () {
        const dispatched: any[] = [];
        const childId = ThreadId.make("thread:delegated-task:child-1");
        const parentId = ThreadId.make("thread:project:parent-1");
        const runId = RunId.make("run:child-1:1");
        const now = DateTime.makeUnsafe("2026-12-17T19:00:00.000Z");

        const fakeOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
          dispatch: (cmd: any) =>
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
          getThreadRecords: (id: ThreadId) =>
            Effect.succeed({
              thread: {
                id,
                archivedAt: null,
                deletedAt: null,
              },
              runs: id === childId ? [{ id: runId, status: "running", ordinal: 1 }] : [],
              messages: [],
            }),
          getTurnItem: () => Effect.succeed(null),
        } as any);

        const supervisor = yield* RunSupervisor.RunSupervisor.pipe(
          Effect.provide(
            RunSupervisor.layer.pipe(Layer.provide(Layer.merge(fakeOrchestrator, fakeProjections))),
          ),
        );

        const mkCmdEvent = (n: number): OrchestrationV2DomainEvent =>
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
              input: "cargo test -p mchyper-server --test broken_baseline",
              output:
                "thread 'broken_baseline_case' (99) panicked at tests/broken.rs:12: assertion failed",
              exitCode: 101,
            },
          }) as unknown as OrchestrationV2DomainEvent;

        // Hit 1 -> observe only
        yield* supervisor.handle(mkCmdEvent(1));
        expect(dispatched).toHaveLength(0);

        // Hit 2 -> surgical steer_active to child
        yield* supervisor.handle(mkCmdEvent(2));
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0].threadId).toBe(childId);
        expect(dispatched[0].dispatchMode).toEqual({ type: "steer_active", targetRunId: runId });
        expect(dispatched[0].deliveryIntent).toBe("auto");

        // Hit 3 -> escalate to parent thread
        yield* supervisor.handle(mkCmdEvent(3));
        expect(dispatched).toHaveLength(2);
        expect(dispatched[1].threadId).toBe(parentId);
        expect(dispatched[1].dispatchMode).toEqual({ type: "queue_after_active" });
        expect(dispatched[1].text).toContain("RunSupervisor");
      }),
  );
});
