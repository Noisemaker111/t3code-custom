// Jobs run by the local Customize hub (customize/src/server/t3-upgrade.ts).
export type HubUpgradeKind = "frontend" | "backend";

export interface HubUpgradeJob {
  readonly kind: HubUpgradeKind;
  readonly state: "running" | "ok" | "failed";
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly message: string;
  readonly restartScheduled: boolean;
}

export interface HubUpgradeStatus {
  readonly jobs: Partial<Record<HubUpgradeKind, HubUpgradeJob>>;
}

export interface HubNightlyResult {
  readonly ok: boolean;
  readonly threadId?: string;
  readonly error?: string;
}

/** A job counts as this click's result only if it started at or after the click. */
export function isJobFromClick(job: HubUpgradeJob | undefined, clickedAt: number): boolean {
  return job !== undefined && Date.parse(job.startedAt) >= clickedAt - 2_000;
}

export function runningUpgrade(status: HubUpgradeStatus | null): HubUpgradeJob | null {
  if (!status) return null;
  return Object.values(status.jobs).find((job) => job?.state === "running") ?? null;
}

/** What a finished job means for the window: reload, wait for the relaunch, or report. */
export function upgradeOutcome(job: HubUpgradeJob): "reload" | "restarting" | "failed" | "running" {
  if (job.state === "running") return "running";
  if (job.state === "failed") return "failed";
  if (job.kind === "frontend") return "reload";
  return job.restartScheduled ? "restarting" : "failed";
}
