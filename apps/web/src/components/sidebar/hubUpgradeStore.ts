import { getHubApiBase, hubGet } from "../workspace-hub/hubApi";
import {
  isJobFromClick,
  runningUpgrade,
  type HubUpgradeJob,
  type HubUpgradeStatus,
} from "./sidebarUpgrade.logic";

const POLL_MS = 2_000;

type Listener = () => void;
type FinishHandler = (job: HubUpgradeJob) => void;

/**
 * Status of the Customize hub's T3 release, shared by every window.
 * Polls only while it runs, and reports a clicked release's end exactly once.
 */
function createHubUpgradeStore() {
  let status: HubUpgradeStatus | null = null;
  let polling = false;
  let loaded = false;
  let click: { at: number; onFinish: FinishHandler } | null = null;
  const listeners = new Set<Listener>();

  const set = (next: HubUpgradeStatus) => {
    status = next;
    const job = next.job;
    if (click && job && job.state !== "running" && isJobFromClick(job, click.at)) {
      const { onFinish } = click;
      click = null;
      onFinish(job);
    }
    for (const listener of listeners) listener();
  };

  const poll = () => {
    if (polling) return;
    polling = true;
    const tick = () => {
      void hubGet<HubUpgradeStatus>("/api/t3/upgrade", { force: true })
        .then((next) => {
          set(next);
          if (runningUpgrade(next)) globalThis.setTimeout(tick, POLL_MS);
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
      // A release started before a window reload keeps reporting until it ends.
      if (!loaded) {
        loaded = true;
        poll();
      }
      return () => listeners.delete(listener);
    },
    /** `onFinish` runs once when this click's release ends. */
    async start(onFinish: FinishHandler) {
      const at = Date.now();
      // 409 means one is already running; its job still comes back for the status display.
      const response = await fetch(`${getHubApiBase()}/api/t3/upgrade`, { method: "POST" });
      if (response.status !== 202 && response.status !== 409)
        throw new Error(`Hub API ${response.status}`);
      const res = (await response.json()) as { job: HubUpgradeJob; started: boolean };
      if (res.started) click = { at, onFinish };
      set({ job: res.job });
      poll();
      return res;
    },
  };
}

export const hubUpgradeStore = createHubUpgradeStore();
