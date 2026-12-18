import { useEffect, useRef } from "react";

import { useJonLabEnabled } from "../hooks/useJonLabs";
import { hasHorizontalScroller } from "./HistorySwipeNavigation";
import { useSidebar } from "./ui/sidebar";

const SWIPE_TRIGGER_DISTANCE = 80;
const SWIPE_AXIS_LOCK_DISTANCE = 12;
const SWIPE_HORIZONTAL_DOMINANCE = 2;
const EDGE_SWIPE_START_MAX_PX = 28;

type SwipeState = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startFromLeftEdge: number;
  horizontal: boolean;
  ignored: boolean;
};

/**
 * Whether a touch drag far enough along X opens the sidebar: a leftward swipe
 * anywhere, or a rightward swipe that started at the main content's left edge.
 * Vertical travel must stay well under horizontal so chat scrolling never fires it.
 */
export function isSidebarSwipe(dx: number, dy: number, startFromLeftEdge: number): boolean {
  const travelX = Math.abs(dx);
  if (travelX < SWIPE_TRIGGER_DISTANCE || travelX < SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy)) {
    return false;
  }
  return dx < 0 || startFromLeftEdge <= EDGE_SWIPE_START_MAX_PX;
}

function swipeAxisLocked(dx: number, dy: number): boolean {
  const travelX = Math.abs(dx);
  const travelY = Math.abs(dy);
  return (
    Math.max(travelX, travelY) >= SWIPE_AXIS_LOCK_DISTANCE &&
    travelX >= SWIPE_HORIZONTAL_DOMINANCE * travelY
  );
}

function isIgnoredSwipePath(path: readonly EventTarget[]): boolean {
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true;
    if (
      node.matches(
        '[role="dialog"], [role="alertdialog"], [role="menu"], [data-app-sidebar], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface], [contenteditable="true"], canvas',
      )
    ) {
      return true;
    }
  }
  return hasHorizontalScroller(path);
}

function mainContentLeftEdge(): number {
  const main = document.querySelector('[data-slot="sidebar-inset"]');
  return main?.getBoundingClientRect().left ?? 0;
}

/**
 * Touch swipe out of the chat into the sidebar (Jon's Labs: chat-swipe-sidebar).
 * Mouse and pen are ignored so desktop dragging and text selection keep working.
 */
export function ChatSwipeSidebar() {
  const enabled = useJonLabEnabled("chat-swipe-sidebar");
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  const swipeRef = useRef<SwipeState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window pointer listeners track a touch gesture outside React state
  useEffect(() => {
    if (!enabled) return;
    const sidebarOpen = isMobile ? openMobile : open;
    if (sidebarOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || swipeRef.current !== null) return;
      if (!document.querySelector("[data-app-sidebar]")) return;
      swipeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startFromLeftEdge: event.clientX - mainContentLeftEdge(),
        horizontal: false,
        ignored: isIgnoredSwipePath(event.composedPath()),
      };
    };
    const onPointerMove = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (
        swipe === null ||
        swipe.pointerId !== event.pointerId ||
        swipe.ignored ||
        swipe.horizontal
      ) {
        return;
      }
      const dx = event.clientX - swipe.startX;
      const dy = event.clientY - swipe.startY;
      if (swipeAxisLocked(dx, dy)) {
        swipe.horizontal = true;
      } else if (Math.abs(dy) >= SWIPE_AXIS_LOCK_DISTANCE && Math.abs(dy) > Math.abs(dx)) {
        swipe.ignored = true;
      }
    };
    // Open on release, not mid-drag: lifting the finger on a sheet that just
    // opened mid-swipe can read as an outside press and dismiss it again.
    const onPointerUp = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId) return;
      swipeRef.current = null;
      if (swipe.ignored || !swipe.horizontal) return;
      const dx = event.clientX - swipe.startX;
      const dy = event.clientY - swipe.startY;
      if (!isSidebarSwipe(dx, dy, swipe.startFromLeftEdge)) return;
      if (isMobile) setOpenMobile(true);
      else setOpen(true);
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (swipeRef.current?.pointerId === event.pointerId) swipeRef.current = null;
    };

    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerUp, { capture: true });
    window.addEventListener("pointercancel", onPointerCancel, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("pointerup", onPointerUp, { capture: true });
      window.removeEventListener("pointercancel", onPointerCancel, { capture: true });
    };
  }, [enabled, isMobile, open, openMobile, setOpen, setOpenMobile]);

  return null;
}
