// The T3 release job run by the Customize hub (customize/tools/customize-hub-blood/src/upgrades.blood).
export interface HubUpgradeJob {
  readonly state: "running" | "ok" | "failed";
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly message: string;
}

export interface HubUpgradeStatus {
  readonly job?: HubUpgradeJob;
}

export interface HubNightlyResult {
  readonly ok: boolean;
  readonly threadId?: string;
  readonly error?: string;
}

/** A job counts as this click's result only if it started at or after the click. */
export function isJobFromClick(job: HubUpgradeJob, clickedAt: number): boolean {
  return Date.parse(job.startedAt) >= clickedAt - 2_000;
}

export function runningUpgrade(status: HubUpgradeStatus | null): HubUpgradeJob | null {
  return status?.job?.state === "running" ? status.job : null;
}
