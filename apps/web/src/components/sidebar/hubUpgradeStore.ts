import { getHubApiBase, hubGet } from "../workspace-hub/hubApi";
import {
  isJobFromClick,
  runningUpgrade,
  type HubUpgradeJob,
  type HubUpgradeKind,
  type HubUpgradeStatus,
} from "./sidebarUpgrade.logic";

const POLL_MS = 2_000;

type Listener = () => void;
type FinishHandler = (job: HubUpgradeJob) => void;

/**
 * Status of the Customize hub's frontend/backend builds, shared by every window.
 * Polls only while a build runs, and reports each clicked build's end exactly once.
 */
export function createHubUpgradeStore(deps: {
  readonly fetchStatus: () => Promise<HubUpgradeStatus>;
  readonly postStart: (kind: HubUpgradeKind) => Promise<{ job: HubUpgradeJob; started: boolean }>;
  readonly schedule: (run: () => void, ms: number) => void;
}) {
  let status: HubUpgradeStatus | null = null;
  let polling = false;
  let loaded = false;
  const listeners = new Set<Listener>();
  const clicks = new Map<HubUpgradeKind, { at: number; onFinish: FinishHandler }>();
  const reported = new Set<string>();

  const set = (next: HubUpgradeStatus) => {
    status = next;
    for (const kind of ["frontend", "backend"] as const) {
      const job = next.jobs[kind];
      const click = clicks.get(kind);
      if (!job || click === undefined || job.state === "running") continue;
      if (!isJobFromClick(job, click.at)) continue;
      const key = `${job.kind}:${job.startedAt}`;
      if (reported.has(key)) continue;
      reported.add(key);
      clicks.delete(kind);
      click.onFinish(job);
    }
    for (const listener of listeners) listener();
  };

  const poll = () => {
    if (polling) return;
    polling = true;
    const tick = () => {
      void deps
        .fetchStatus()
        .then((next) => {
          set(next);
          if (runningUpgrade(next)) deps.schedule(tick, POLL_MS);
          else polling = false;
        })
        .catch(() => {
          polling = false;
        });
    };
    tick();
  };

  return {
    getSnapshot: () => status,
    subscribe(listener: Listener) {
      listeners.add(listener);
      // A build started before a window reload keeps reporting until it ends.
      if (!loaded) {
        loaded = true;
        poll();
      }
      return () => listeners.delete(listener);
    },
    /** `onFinish` runs once when this click's build ends. */
    async start(kind: HubUpgradeKind, onFinish: FinishHandler) {
      clicks.set(kind, { at: Date.now(), onFinish });
      const res = await deps.postStart(kind).catch((error: unknown) => {
        clicks.delete(kind);
        throw error;
      });
      set({ jobs: { ...status?.jobs, [res.job.kind]: res.job } });
      if (!res.started) clicks.delete(kind);
      poll();
      return res;
    },
  };
}


export const hubUpgradeStore = createHubUpgradeStore({
  fetchStatus: () => hubGet<HubUpgradeStatus>("/api/t3/upgrade", { force: true }),
  async postStart(kind) {
    // 409 means a build is already running; its job still comes back for the status display.
    const res = await fetch(`${getHubApiBase()}/api/t3/upgrade/${kind}`, { method: "POST" });
    if (res.status !== 202 && res.status !== 409) throw new Error(`Hub API ${res.status}`);
    return (await res.json()) as { job: HubUpgradeJob; started: boolean };
  },
  schedule: (run, ms) => void globalThis.setTimeout(run, ms),
});
