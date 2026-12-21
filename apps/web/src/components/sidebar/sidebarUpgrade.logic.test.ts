import { describe, expect, it } from "vite-plus/test";

import {
  isJobFromClick,
  runningUpgrade,
  upgradeOutcome,
  type HubUpgradeJob,
} from "./sidebarUpgrade.logic";

const job = (overrides: Partial<HubUpgradeJob>): HubUpgradeJob => ({
  kind: "frontend",
  state: "ok",
  startedAt: "2026-12-20T12:00:00.000Z",
  finishedAt: null,
  message: "",
  restartScheduled: false,
  ...overrides,
});

describe("sidebar upgrade logic", () => {
  it("reloads after a frontend publish and waits for the relaunch after a backend install", () => {
    expect(upgradeOutcome(job({ kind: "frontend" }))).toBe("reload");
    expect(upgradeOutcome(job({ kind: "backend", restartScheduled: true }))).toBe("restarting");
    expect(upgradeOutcome(job({ kind: "frontend", state: "failed" }))).toBe("failed");
    expect(upgradeOutcome(job({ state: "running" }))).toBe("running");
  });

  it("treats a backend install without a scheduled relaunch as a failure", () => {
    expect(upgradeOutcome(job({ kind: "backend", restartScheduled: false }))).toBe("failed");
  });

  it("ignores a job left over from before the click", () => {
    const clickedAt = Date.parse("2026-12-20T12:05:00.000Z");
    expect(isJobFromClick(job({}), clickedAt)).toBe(false);
    expect(isJobFromClick(job({ startedAt: "2026-12-20T12:05:00.500Z" }), clickedAt)).toBe(true);
    expect(isJobFromClick(undefined, clickedAt)).toBe(false);
  });

  it("finds the running job across kinds", () => {
    expect(runningUpgrade(null)).toBeNull();
    expect(
      runningUpgrade({
        jobs: { frontend: job({}), backend: job({ kind: "backend", state: "running" }) },
      })?.kind,
    ).toBe("backend");
  });
});
