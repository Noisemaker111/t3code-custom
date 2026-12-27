// How the server's upgrade of itself stands, shared by everything that shows it. Asked for once, then
// only while one runs, through the restart in the middle of it.
import type { UpgradeStatus } from "@t3tools/shared/selfUpgrade";

import { companionFetch, companionRequest } from "../chat/ThreadCompanionApi";

const PATH = "/api/t3/upgrade";
const ASK_EVERY_MS = 2_000;

type FinishHandler = (status: UpgradeStatus, upgraded: boolean) => void;

function createSelfUpgradeStore() {
  let status: UpgradeStatus | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let click: { readonly from: string | null; readonly onFinish: FinishHandler } | null = null;
  const listeners = new Set<() => void>();

  const set = (next: UpgradeStatus) => {
    status = next;
    if (click && next.job?.state !== "running") {
      const { from, onFinish } = click;
      click = null;
      onFinish(next, next.revision !== from);
    }
    for (const listener of listeners) listener();
  };

  const ask = async () => {
    clearTimeout(timer);
    const next = await companionFetch<UpgradeStatus>(PATH).catch(() => null);
    if (next) set(next);
    // T3 does not answer while it restarts, which is part of an upgrade.
    if (status?.job?.state === "running") timer = setTimeout(() => void ask(), ASK_EVERY_MS);
  };

  return {
    getSnapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (status === null) void ask();
      return () => listeners.delete(listener);
    },
    /** `onFinish` runs once, when this click's upgrade ends. False when one was already running. */
    async start(onFinish: FinishHandler): Promise<boolean> {
      const from = status?.revision ?? null;
      const response = await companionRequest(PATH, { init: { method: "POST" } });
      if (response.status !== 202 && response.status !== 409)
        throw new Error(`HTTP ${response.status}`);
      if (response.status === 202) click = { from, onFinish };
      set((await response.json()) as UpgradeStatus);
      void ask();
      return response.status === 202;
    },
  };
}

export const selfUpgradeStore = createSelfUpgradeStore();
