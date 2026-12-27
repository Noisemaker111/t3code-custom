/** What the server says about upgrading itself, read by the sidebar's Upgrade T3 button. */
export interface UpgradeStatus {
  /** The commit this server was built from; null when it is not an installed release. */
  readonly revision: string | null;
  readonly job: {
    readonly state: "running" | "ok" | "failed";
    readonly startedAt: string;
    /** The release's newest line. */
    readonly message: string;
  } | null;
}
