import { RefreshCwIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  applyWebUpdate,
  readRunningWebReleaseSha,
  watchForWebUpdate,
  type WebReleaseStamp,
} from "../../lib/webUpdate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

let latestAvailable: WebReleaseStamp | null = null;
const listeners = new Set<() => void>();
let activeWatcher: ReturnType<typeof watchForWebUpdate> | null = null;

function subscribeWebUpdate(listener: () => void): () => void {
  listeners.add(listener);
  if (!activeWatcher) {
    const runningSha = readRunningWebReleaseSha();
    if (runningSha) {
      const watcher = watchForWebUpdate({
        runningSha,
        onUpdateAvailable: (live) => {
          latestAvailable = live;
          for (const notify of listeners) notify();
        },
      });
      activeWatcher = watcher;
      void watcher.start();
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && activeWatcher) {
      activeWatcher.stop();
      activeWatcher = null;
    }
  };
}

/**
 * Surfaces a one-click bottom-left reload pill whenever `/release.json` moves
 * ahead of the running bundle's `<meta name="t3-release">` stamp.
 */
export function WebUpdatePill() {
  const gt = useGT();
  const available = useSyncExternalStore(
    subscribeWebUpdate,
    () => latestAvailable,
    () => null,
  );

  if (!available) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid="web-update-pill"
            onClick={() => applyWebUpdate()}
            className="flex w-full items-center gap-2 rounded-lg bg-sidebar-control-surface px-2.5 py-2 text-left text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover"
          />
        }
      >
        <RefreshCwIcon className="size-3.5 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate">
          <T>Update ready</T>
        </span>
        <span className="shrink-0 font-mono text-3xs text-muted-foreground">
          {available.sha.slice(0, 7)}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top" align="start">
        {gt`New web build ready (${{ version: available.version }}, ${{ sha: available.sha.slice(0, 7) }}). Click to reload without interrupting running chats.`}
      </TooltipPopup>
    </Tooltip>
  );
}
