import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createHubUpgradeStore } from "./hubUpgradeStore";
import type { HubUpgradeJob, HubUpgradeStatus } from "./sidebarUpgrade.logic";

const NOW = "2026-12-20T12:00:00.000Z";

const job = (overrides: Partial<HubUpgradeJob>): HubUpgradeJob => ({
  kind: "frontend",
  state: "running",
  startedAt: NOW,
  finishedAt: null,
  message: "",
  restartScheduled: false,
  ...overrides,
});

function harness(statuses: HubUpgradeStatus[]) {
  const timers: Array<() => void> = [];
  const store = createHubUpgradeStore({
    fetchStatus: async () => statuses.shift() ?? { jobs: {} },
    postStart: async (kind) => ({ job: job({ kind }), started: true }),
    schedule: (run) => void timers.push(run),
  });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { store, timers, flush };
}

describe("hub upgrade store", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports a clicked build once when it finishes and then stops polling", async () => {
    const finished = job({ state: "ok" });
    const { store, timers, flush } = harness([
      { jobs: { frontend: job({ startedAt: finished.startedAt }) } },
      { jobs: { frontend: finished } },
      { jobs: { frontend: finished } },
    ]);
    const seen: HubUpgradeJob[] = [];
    await store.start("frontend", (done) => seen.push(done));
    await flush();
    expect(timers).toHaveLength(1);
    timers.shift()!();
    await flush();
    expect(seen.map((done) => done.state)).toEqual(["ok"]);
    expect(timers).toHaveLength(0);
    expect(store.getSnapshot()?.jobs.frontend?.state).toBe("ok");
  });

  it("does not report a build that finished before the click", async () => {
    const old = job({ state: "failed", startedAt: "2020-01-01T00:00:00.000Z" });
    const { store, flush } = harness([{ jobs: { backend: old } }]);
    const seen: HubUpgradeJob[] = [];
    const unsubscribe = store.subscribe(() => {});
    await flush();
    expect(store.getSnapshot()?.jobs.backend?.state).toBe("failed");
    expect(seen).toHaveLength(0);
    unsubscribe();
  });

  it("forgets a click whose start request failed", async () => {
    const store = createHubUpgradeStore({
      fetchStatus: async () => ({ jobs: {} }),
      postStart: async () => {
        throw new Error("hub down");
      },
      schedule: () => {},
    });
    await expect(store.start("frontend", () => {})).rejects.toThrow("hub down");
  });
});
