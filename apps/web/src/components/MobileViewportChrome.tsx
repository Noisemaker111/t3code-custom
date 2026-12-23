import { WifiOffIcon } from "lucide-react";
import { T } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { isElectron } from "../env";

const VISUAL_VIEWPORT_KEYBOARD_GAP_PX = 120;

function subscribeOnlineStatus(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function readIsOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function readServerIsOffline(): boolean {
  return false;
}

/**
 * Keeps the root layout pinned to the visible visualViewport band on mobile
 * browsers (notably iOS Safari) that open the soft keyboard without shrinking
 * the layout viewport, and surfaces a compact offline pill on any route.
 */
export function MobileViewportChrome() {
  const isOffline = useSyncExternalStore(subscribeOnlineStatus, readIsOffline, readServerIsOffline);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors visualViewport geometry onto root CSS vars while a soft keyboard overlays the layout viewport
  useEffect(() => {
    if (isElectron || typeof window === "undefined") return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let rafId: number | null = null;

    const isEditableFocused = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return false;
      return (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active.isContentEditable
      );
    };

    const clear = () => {
      if (root.dataset.visualViewportResized === undefined) return;
      delete root.dataset.visualViewportResized;
      root.style.removeProperty("--app-visual-viewport-height");
      root.style.removeProperty("--app-visual-viewport-offset-top");
      // iOS Safari can leave the document scrolled after dismissing the soft keyboard.
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
    };

    const sync = () => {
      rafId = null;
      // Ignore pinch-zoomed viewports; pinch zoom manages its own scrolling/panning.
      if (viewport.scale > 1.01) {
        clear();
        return;
      }
      const height = Math.round(viewport.height);
      const offsetTop = Math.max(0, Math.round(viewport.offsetTop));
      const keyboardOverlay = window.innerHeight - height > VISUAL_VIEWPORT_KEYBOARD_GAP_PX;
      // Only pin #root to visualViewport when the soft keyboard is actually open;
      // transient offsetTop > 1 during iOS rubber-band overscroll must not reflow the page.
      if (keyboardOverlay || (offsetTop > 1 && isEditableFocused())) {
        root.dataset.visualViewportResized = "true";
        root.style.setProperty("--app-visual-viewport-height", `${height}px`);
        root.style.setProperty("--app-visual-viewport-offset-top", `${offsetTop}px`);
      } else {
        clear();
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(sync);
    };

    sync();
    viewport.addEventListener("resize", scheduleSync);
    viewport.addEventListener("scroll", scheduleSync);
    window.addEventListener("orientationchange", scheduleSync);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      viewport.removeEventListener("resize", scheduleSync);
      viewport.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("orientationchange", scheduleSync);
      clear();
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-mobile-offline-banner="true"
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--workspace-fixed-controls-top)+var(--workspace-topbar-height)+0.25rem)] z-[110] flex justify-center px-3"
    >
      <div className="inline-flex items-center gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-3 py-1 text-xs font-medium text-warning-foreground shadow-sm">
        <WifiOffIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <T>Offline · reconnecting when back online</T>
      </div>
    </div>
  );
}
