import { WifiOffIcon } from "lucide-react";
import { T } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { isElectron } from "../env";
import {
  computeMobileViewportState,
  isEditableElement,
  type MobileViewportBaseline,
} from "../lib/mobileViewport";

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

type NavigatorWithVirtualKeyboard = Navigator & {
  readonly virtualKeyboard?: EventTarget & {
    readonly boundingRect: Pick<DOMRectReadOnly, "height">;
    readonly overlaysContent: boolean;
  };
};

/**
 * Keeps the root layout pinned to the visible visualViewport band on mobile
 * browsers (notably iOS Safari) that open the soft keyboard without shrinking
 * the layout viewport, collapses redundant safe-area insets while the keyboard
 * is up, and surfaces a compact offline pill on any route.
 */
export function MobileViewportChrome() {
  const isOffline = useSyncExternalStore(subscribeOnlineStatus, readIsOffline, readServerIsOffline);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors visualViewport and soft-keyboard geometry onto root CSS vars
  useEffect(() => {
    if (isElectron || typeof window === "undefined") return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const virtualKeyboard = (navigator as NavigatorWithVirtualKeyboard).virtualKeyboard;
    let rafId: number | null = null;
    let baseline: MobileViewportBaseline | null = null;

    const clearResized = () => {
      if (root.dataset.visualViewportResized !== undefined) {
        delete root.dataset.visualViewportResized;
        root.style.removeProperty("--app-visual-viewport-height");
        root.style.removeProperty("--app-visual-viewport-offset-top");
        // iOS Safari can leave the document scrolled after dismissing the soft keyboard.
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
      }
      root.style.removeProperty("--app-safe-area-top-active");
    };

    const clearAll = () => {
      clearResized();
      if (root.dataset.keyboardOpen !== undefined) {
        delete root.dataset.keyboardOpen;
      }
      root.style.removeProperty("--app-safe-area-bottom-active");
    };

    const sync = () => {
      rafId = null;
      const virtualKeyboardHeight =
        virtualKeyboard &&
        (virtualKeyboard.overlaysContent || virtualKeyboard.boundingRect.height > 0)
          ? virtualKeyboard.boundingRect.height
          : 0;
      const next = computeMobileViewportState(
        {
          innerHeight: window.innerHeight,
          visualHeight: viewport.height,
          visualWidth: viewport.width,
          visualOffsetTop: viewport.offsetTop,
          visualScale: viewport.scale,
          editableFocused: isEditableElement(document.activeElement),
          virtualKeyboardHeight,
        },
        baseline,
      );
      baseline = next.baseline;

      if (next.resized) {
        root.dataset.visualViewportResized = "true";
        root.style.setProperty("--app-visual-viewport-height", `${next.heightPx}px`);
        root.style.setProperty("--app-visual-viewport-offset-top", `${next.offsetTopPx}px`);
        if (next.collapseTopSafeArea) {
          root.style.setProperty("--app-safe-area-top-active", "0px");
        } else {
          root.style.removeProperty("--app-safe-area-top-active");
        }
      } else {
        clearResized();
      }

      if (next.keyboardOpen) {
        root.dataset.keyboardOpen = "true";
      } else if (root.dataset.keyboardOpen !== undefined) {
        delete root.dataset.keyboardOpen;
      }

      if (next.collapseBottomSafeArea) {
        root.style.setProperty("--app-safe-area-bottom-active", "0px");
      } else {
        root.style.removeProperty("--app-safe-area-bottom-active");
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
    document.addEventListener("focusin", scheduleSync, true);
    document.addEventListener("focusout", scheduleSync, true);
    virtualKeyboard?.addEventListener("geometrychange", scheduleSync);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      viewport.removeEventListener("resize", scheduleSync);
      viewport.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("orientationchange", scheduleSync);
      document.removeEventListener("focusin", scheduleSync, true);
      document.removeEventListener("focusout", scheduleSync, true);
      virtualKeyboard?.removeEventListener("geometrychange", scheduleSync);
      clearAll();
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-mobile-offline-banner="true"
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--app-visual-viewport-offset-top,0px)+var(--workspace-fixed-controls-top)+var(--workspace-topbar-height)+0.25rem)] z-[110] flex justify-center px-3"
    >
      <div className="inline-flex items-center gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-3 py-1 text-xs font-medium text-warning-foreground shadow-sm">
        <WifiOffIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <T>Offline · reconnecting when back online</T>
      </div>
    </div>
  );
}
