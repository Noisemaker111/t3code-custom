import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveSubagentRobotDockItems,
  resolveSubagentRobotBrand,
  resolveSubagentRobotPose,
} from "./subagentRobotDock.logic";

function makeRow(input: {
  id: string;
  runId: string;
  status: OrchestrationV2TurnItemStatus;
  model: string;
  driver: string;
  startedAt: string;
}): ThreadSubagentOverviewRow {
  const startedAt = DateTime.makeUnsafe(input.startedAt);
  const active =
    input.status === "running" || input.status === "waiting" || input.status === "pending";
  const subagent = {
    id: NodeId.make(input.id),
    threadId: ThreadId.make("parent"),
    runId: RunId.make(input.runId),
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "assistant",
    driver: ProviderDriverKind.make(input.driver),
    providerInstanceId: ProviderInstanceId.make(input.driver),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${input.id}`),
    nativeTaskRef: null,
    prompt: input.id,
    title: input.id,
    model: input.model,
    status: input.status,
    startedAt,
    completedAt: active ? null : startedAt,
    updatedAt: startedAt,
    progress: null,
    result: null,
    error: null,
  } as unknown as OrchestrationV2Subagent;
  return {
    key: `thread:child-${input.id}`,
    depth: 0,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: ThreadId.make(`child-${input.id}`),
    subagent,
    rawSubagent: subagent,
    childShell: null,
    workflowGroup: null,
    stopTarget: null,
    status: input.status,
    active,
    subtreeActive: active,
    childCount: 0,
    startedAt,
    completedAt: active ? null : startedAt,
    updatedAt: startedAt,
    sortTimeMs: DateTime.toEpochMillis(startedAt),
  };
}

describe("resolveSubagentRobotBrand", () => {
  it("maps Google, Claude, OpenAI, and Ember models to their exact brand colors", () => {
    expect(resolveSubagentRobotBrand({ model: "gemini-4-neon", driver: "antigravity" })).toBe(
      "google",
    );
    expect(resolveSubagentRobotBrand({ model: "claude-opus-5-5", driver: "claudeAgent" })).toBe(
      "claude",
    );
    // Claude running on Antigravity must still resolve to Claude orange, not Google blue.
    expect(resolveSubagentRobotBrand({ model: "claude-opus-5-5", driver: "antigravity" })).toBe(
      "claude",
    );
    expect(resolveSubagentRobotBrand({ model: "gpt-6.2-sol", driver: "codex" })).toBe("openai");
    expect(resolveSubagentRobotBrand({ model: "gpt-6-luna", driver: "codex" })).toBe("openai");
    expect(resolveSubagentRobotBrand({ model: "muse/muse-ember-1.1", driver: "opencode" })).toBe(
      "ember",
    );
  });

  it("falls back to driver or parent model when subagent model is unset or auto", () => {
    expect(
      resolveSubagentRobotBrand({
        model: "auto",
        driver: "antigravity",
        fallbackModel: "gemini-4-hydrogen",
      }),
    ).toBe("google");
    expect(resolveSubagentRobotBrand({ model: null, driver: "claudeAgent" })).toBe("claude");
    expect(resolveSubagentRobotBrand({ model: null, driver: "codex" })).toBe("openai");
    expect(resolveSubagentRobotBrand({ model: null, driver: "muse" })).toBe("ember");
  });
});

describe("resolveSubagentRobotPose", () => {
  it("maps running, waiting/pending/attention, completed/idle, and failed states", () => {
    expect(resolveSubagentRobotPose({ status: "running" })).toBe("running");
    expect(resolveSubagentRobotPose({ status: "waiting" })).toBe("waiting");
    expect(resolveSubagentRobotPose({ status: "pending" })).toBe("waiting");
    expect(resolveSubagentRobotPose({ status: "idle", parked: true })).toBe("waiting");
    expect(resolveSubagentRobotPose({ status: "running", needsAttention: "approval" })).toBe(
      "waiting",
    );
    expect(resolveSubagentRobotPose({ status: "completed" })).toBe("sleeping");
    expect(resolveSubagentRobotPose({ status: "idle" })).toBe("sleeping");
    expect(resolveSubagentRobotPose({ status: "failed" })).toBe("failed");
  });
});

describe("deriveSubagentRobotDockItems", () => {
  it("hides the dock completely when no subagents are active", () => {
    const oldDone = makeRow({
      id: "old-1",
      runId: "run-1",
      status: "completed",
      model: "claude-opus-5-5",
      driver: "claudeAgent",
      startedAt: "2026-12-16T10:00:00Z",
    });
    const result = deriveSubagentRobotDockItems({
      rows: [oldDone],
      projection: { runs: [], subagents: [oldDone.subagent!] },
      pendingSubagentTasks: [],
      turnItems: [],
      subagentRequests: undefined,
      providers: undefined,
    });
    expect(result.items).toEqual([]);
  });

  it("shows only the current active wave (including its completed members) and excludes past waves", () => {
    const pastDone = makeRow({
      id: "yesterday-1",
      runId: "run-old",
      status: "completed",
      model: "gpt-6.2-sol",
      driver: "codex",
      startedAt: "2026-12-16T10:00:00Z",
    });
    const waveDone = makeRow({
      id: "wave-done-1",
      runId: "run-now",
      status: "completed",
      model: "claude-opus-5-5",
      driver: "claudeAgent",
      startedAt: "2026-12-17T19:00:01Z",
    });
    const waveRunning = makeRow({
      id: "wave-run-2",
      runId: "run-now",
      status: "running",
      model: "gemini-4-neon",
      driver: "antigravity",
      startedAt: "2026-12-17T19:00:02Z",
    });
    const waveWaiting = makeRow({
      id: "wave-wait-3",
      runId: "run-now",
      status: "waiting",
      model: "muse/muse-ember-1.1",
      driver: "opencode",
      startedAt: "2026-12-17T19:00:03Z",
    });

    const result = deriveSubagentRobotDockItems({
      rows: [waveRunning, waveWaiting, waveDone, pastDone],
      projection: {
        runs: [],
        subagents: [
          pastDone.subagent!,
          waveDone.subagent!,
          waveRunning.subagent!,
          waveWaiting.subagent!,
        ],
      },
      pendingSubagentTasks: [],
      turnItems: [],
      subagentRequests: undefined,
      providers: undefined,
    });

    expect(result.items.map((item) => [item.title, item.brand, item.pose])).toEqual([
      ["wave-done-1", "claude", "sleeping"],
      ["wave-run-2", "google", "running"],
      ["wave-wait-3", "ember", "waiting"],
    ]);
  });
});
