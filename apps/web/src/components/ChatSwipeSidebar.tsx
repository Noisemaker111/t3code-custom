import { useEffect, useRef } from "react";

import { useJonLabEnabled } from "../hooks/useJonLabs";
import { hasHorizontalScroller } from "./HistorySwipeNavigation";
import { useSidebar } from "./ui/sidebar";

const SWIPE_TRIGGER_DISTANCE = 80;
const SWIPE_AXIS_LOCK_DISTANCE = 12;
const SWIPE_HORIZONTAL_DOMINANCE = 2;
// A rightward swipe opens the left sidebar when it starts in the left portion of the chat:
// at least a thumb-friendly 180px, up to 55% of the main content on wide screens.
const EDGE_ZONE_MIN_PX = 180;
const EDGE_ZONE_MAX_PX = 360;
const EDGE_ZONE_FRACTION = 0.55;
// A short, fast flick commits too, so a quick swipe does not need the full drag distance.
const FLICK_MIN_DISTANCE = 36;
const FLICK_MIN_VELOCITY_PX_PER_MS = 0.45;
const VELOCITY_WINDOW_MS = 120;
// Fallback timeout after the sheet's close transition finishes; transitionend clears sooner.
const SHEET_CLOSE_SETTLE_MS = 280;

type SwipeDirection = 1 | -1 | 0;

type VelocitySample = { readonly x: number; readonly time: number };

type SheetPreview = {
  readonly popup: HTMLElement;
  readonly backdrop: HTMLElement | null;
  readonly width: number;
};

type SwipeState = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startFromLeftEdge: number;
  readonly mainWidth: number;
  readonly wasOpen: boolean;
  readonly path: readonly EventTarget[];
  horizontal: boolean;
  ignored: boolean;
  ignoredChecked: boolean;
  direction: SwipeDirection;
  previewActive: boolean;
  preview: SheetPreview | null;
  lastMoveX: number;
  lastMoveY: number;
  lastMoveTime: number;
  samples: VelocitySample[];
};

/** How far from the main content's left edge a rightward opening swipe may start. */
export function openEdgeZoneWidth(mainWidth: number): number {
  return Math.min(EDGE_ZONE_MAX_PX, Math.max(EDGE_ZONE_MIN_PX, mainWidth * EDGE_ZONE_FRACTION));
}

/**
 * Whether a touch drag far enough along X opens the sidebar: a leftward swipe
 * anywhere, or a rightward swipe that started in the left portion of the chat.
 * Vertical travel must stay well under horizontal so chat scrolling never fires it.
 */
export function isSidebarSwipe(
  dx: number,
  dy: number,
  startFromLeftEdge: number,
  mainWidth = 0,
): boolean {
  const travelX = Math.abs(dx);
  if (travelX < SWIPE_TRIGGER_DISTANCE || travelX < SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy)) {
    return false;
  }
  return dx < 0 || startFromLeftEdge <= openEdgeZoneWidth(mainWidth);
}

/** Whether a leftward touch drag far enough along X closes an open sidebar. */
export function isSidebarCloseSwipe(dx: number, dy: number): boolean {
  return dx <= -SWIPE_TRIGGER_DISTANCE && Math.abs(dx) >= SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy);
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
        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="slider"], [data-slot="slider"], [data-slot="combobox-popup"], [data-app-sidebar], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface], [contenteditable="true"], canvas',
      )
    ) {
      return true;
    }
  }
  return hasHorizontalScroller(path);
}

// The open sheet itself is the swipe surface for closing, so only nested surfaces
// (menus, dialogs opened from the sheet, text fields) and horizontal scrollers block it.
function isIgnoredCloseSwipePath(path: readonly EventTarget[]): boolean {
  const insideSheet: EventTarget[] = [];
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (node.matches('[data-slot="sidebar"][data-mobile="true"]')) break;
    insideSheet.push(node);
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true;
    if (
      node.matches(
        '[role="menu"], [role="listbox"], [role="slider"], [data-slot="slider"], [data-slot="combobox-popup"], [role="alertdialog"], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface], [contenteditable="true"], canvas',
      )
    ) {
      return true;
    }
    if (node.matches('[role="dialog"]') && !node.matches('[data-slot="sidebar"]')) return true;
  }
  return hasHorizontalScroller(insideSheet);
}

function mainContentBounds(): { left: number; width: number } {
  const main = document.querySelector('[data-slot="sidebar-inset"]');
  if (!main) return { left: 0, width: window.innerWidth };
  const rect = main.getBoundingClientRect();
  return { left: rect.left, width: rect.width };
}

function findSheetPreview(): SheetPreview | null {
  const popup = document.querySelector<HTMLElement>('[data-slot="sidebar"][data-mobile="true"]');
  if (!popup) return null;
  const viewport = popup.closest('[data-slot="sheet-viewport"]');
  // The backdrop sits beside the viewport in the sheet portal; it does not always
  // carry its data-slot through, so fall back to that sibling position.
  const backdrop =
    viewport?.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="sheet-backdrop"]') ??
    (viewport?.previousElementSibling instanceof HTMLElement
      ? viewport.previousElementSibling
      : null) ??
    document.querySelector<HTMLElement>('[data-slot="sheet-backdrop"]');
  return { popup, backdrop, width: popup.offsetWidth || window.innerWidth };
}

function applySheetPreview(preview: SheetPreview, revealedPx: number): void {
  const { popup, backdrop, width } = preview;
  const revealed = Math.min(width, Math.max(0, revealedPx));
  popup.style.transition = "none";
  // The sheet's own translate utility would add to this transform; the inline value replaces it while dragging.
  popup.style.translate = "none";
  popup.style.visibility = "visible";
  popup.style.opacity = "1";
  popup.style.transform = `translate3d(${-(width - revealed)}px, 0, 0)`;
  if (backdrop) {
    backdrop.style.transition = "none";
    backdrop.style.opacity = String(revealed / width);
  }
}

function clearSheetPreviewStyles(preview: SheetPreview): void {
  preview.popup.style.transition = "";
  preview.popup.style.translate = "";
  preview.popup.style.transform = "";
  preview.popup.style.opacity = "";
  preview.popup.style.visibility = "";
  if (preview.backdrop) {
    preview.backdrop.style.transition = "";
    preview.backdrop.style.opacity = "";
  }
}

/** Lets the sheet's CSS transition run from its dragged spot back to fully open. */
function settleSheetPreviewOpen(preview: SheetPreview | null): void {
  if (!preview) return;
  preview.popup.style.transition = "";
  preview.popup.style.translate = "";
  preview.popup.style.visibility = "";
  void preview.popup.offsetWidth;
  preview.popup.style.transform = "";
  preview.popup.style.opacity = "";
  if (preview.backdrop) {
    preview.backdrop.style.transition = "";
    preview.backdrop.style.opacity = "";
  }
}

/**
 * Slides the sheet fully away, then closes it. The inline ending values keep it
 * invisible while its own close transition runs; styles are cleared afterwards.
 */
function settleSheetPreviewClosed(
  preview: SheetPreview | null,
  close: () => void,
  cleanup: (preview: SheetPreview) => void,
): void {
  if (!preview) {
    close();
    return;
  }
  preview.popup.style.transition = "";
  preview.popup.style.translate = "";
  void preview.popup.offsetWidth;
  preview.popup.style.transform = `translate3d(${-preview.width}px, 0, 0)`;
  preview.popup.style.opacity = "0";
  if (preview.backdrop) {
    preview.backdrop.style.transition = "";
    preview.backdrop.style.opacity = "0";
  }
  close();
  cleanup(preview);
}

/**
 * Touch swipes between chat and sidebar: closed, rightward from the chat's left
 * portion (or leftward anywhere) opens it; open on mobile, leftward closes it.
 * Dragging back or releasing short cancels; on mobile the sheet follows the finger.
 */
export function ChatSwipeSidebar() {
  const enabled = useJonLabEnabled("chat-swipe-sidebar");
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  const sidebarStateRef = useRef({ isMobile, open, openMobile, setOpen, setOpenMobile });
  const swipeRef = useRef<SwipeState | null>(null);
  const pendingCleanupRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    onTransitionEnd: ((event: TransitionEvent) => void) | null;
    preview: SheetPreview;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest sidebar state readable from long-lived gesture listeners without tearing down mid-drag
  useEffect(() => {
    sidebarStateRef.current = { isMobile, open, openMobile, setOpen, setOpenMobile };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window pointer listeners track a touch gesture outside React state
  useEffect(() => {
    if (!enabled) return;

    const flushPendingCleanup = () => {
      const pending = pendingCleanupRef.current;
      if (!pending) return;
      pendingCleanupRef.current = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (pending.onTransitionEnd !== null) {
        pending.preview.popup.removeEventListener("transitionend", pending.onTransitionEnd);
      }
      clearSheetPreviewStyles(pending.preview);
    };
    const schedulePreviewCleanup = (preview: SheetPreview) => {
      flushPendingCleanup();
      const finish = () => {
        if (pendingCleanupRef.current?.preview === preview) flushPendingCleanup();
      };
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === preview.popup && event.propertyName === "transform") finish();
      };
      preview.popup.addEventListener("transitionend", onTransitionEnd);
      pendingCleanupRef.current = {
        preview,
        onTransitionEnd,
        timer: setTimeout(finish, SHEET_CLOSE_SETTLE_MS),
      };
    };
    const recordVelocitySample = (swipe: SwipeState, x: number, time: number) => {
      swipe.samples.push({ x, time });
      const cutoff = time - VELOCITY_WINDOW_MS;
      while (swipe.samples.length > 2 && swipe.samples[0]!.time < cutoff) {
        swipe.samples.shift();
      }
    };
    // Suppress only the single synthetic click emitted by the swipe release,
    // and drop the guard immediately on the next tap so rapid follow-up taps work.
    let activeClickGuard: { clear: () => void } | null = null;
    const clearClickGuard = () => {
      activeClickGuard?.clear();
      activeClickGuard = null;
    };
    const engageClickGuard = () => {
      clearClickGuard();
      const stopClick = (event: Event) => {
        event.stopPropagation();
        event.preventDefault();
        clearClickGuard();
      };
      const timer = setTimeout(clearClickGuard, 300);
      window.addEventListener("click", stopClick, { capture: true });
      activeClickGuard = {
        clear: () => {
          clearTimeout(timer);
          window.removeEventListener("click", stopClick, { capture: true });
        },
      };
    };
    const applyPreview = (swipe: SwipeState, dx: number) => {
      if (swipe.preview === null || swipe.preview.width === 0) swipe.preview = findSheetPreview();
      const preview = swipe.preview;
      if (!preview || preview.width === 0) return;
      const revealed = swipe.wasOpen
        ? preview.width - Math.min(preview.width, Math.max(0, -dx))
        : Math.min(preview.width, Math.max(0, swipe.direction * dx));
      applySheetPreview(preview, revealed);
    };
    const settleClosed = (swipe: SwipeState) => {
      const preview = swipe.preview;
      settleSheetPreviewClosed(
        preview,
        () => sidebarStateRef.current.setOpenMobile(false),
        (sheet) => schedulePreviewCleanup(sheet),
      );
      if (!preview) flushPendingCleanup();
    };
    // Claim horizontal touchmoves so Chromium and iOS Safari do not cancel an active sidebar
    // drag into a native scroll pan; vertical scrolls stay untouched.
    let touchMoveAttached = false;
    const detachTouchMove = () => {
      if (!touchMoveAttached) return;
      touchMoveAttached = false;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
    };
    const onTouchMove = (event: TouchEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.ignored) return;
      if (event.touches.length !== 1) {
        // Multi-touch (pinch zoom) must cancel any sidebar drag cleanly.
        swipe.ignored = true;
        detachTouchMove();
        if (swipe.previewActive) {
          if (swipe.wasOpen) settleSheetPreviewOpen(swipe.preview);
          else settleClosed(swipe);
          swipe.previewActive = false;
        }
        return;
      }
      const touch = event.touches[0]!;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      if (swipe.horizontal) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (!swipeAxisLocked(dx, dy)) return;
      if (!swipe.ignoredChecked) {
        swipe.ignoredChecked = true;
        swipe.ignored = swipe.wasOpen
          ? isIgnoredCloseSwipePath(swipe.path)
          : isIgnoredSwipePath(swipe.path);
        if (swipe.ignored) {
          detachTouchMove();
          return;
        }
      }
      const state = sidebarStateRef.current;
      if (!swipe.wasOpen) {
        if (dx > 0 && swipe.startFromLeftEdge <= openEdgeZoneWidth(swipe.mainWidth)) {
          swipe.direction = 1;
        } else if (dx < 0) {
          swipe.direction = -1;
        } else {
          swipe.ignored = true;
          detachTouchMove();
          return;
        }
      } else if (!state.isMobile || dx >= 0) {
        swipe.ignored = true;
        detachTouchMove();
        return;
      } else {
        swipe.direction = -1;
      }
      swipe.horizontal = true;
      if (event.cancelable) event.preventDefault();
      if (state.isMobile) {
        swipe.previewActive = true;
        if (!swipe.wasOpen) state.setOpenMobile(true);
      }
      swipe.lastMoveX = touch.clientX;
      swipe.lastMoveY = touch.clientY;
      swipe.lastMoveTime = event.timeStamp;
      if (swipe.previewActive) applyPreview(swipe, dx);
    };
    const attachTouchMove = () => {
      if (touchMoveAttached) return;
      touchMoveAttached = true;
      window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    };

    const onPointerDown = (event: PointerEvent) => {
      clearClickGuard();
      if (event.pointerType !== "touch" || swipeRef.current !== null) return;
      if ((window.visualViewport?.scale ?? 1) > 1.05) return;
      if (!document.querySelector("[data-app-sidebar]")) return;
      flushPendingCleanup();
      const state = sidebarStateRef.current;
      const sidebarOpen = state.isMobile ? state.openMobile : state.open;
      const bounds = mainContentBounds();
      const path = event.composedPath();
      swipeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startFromLeftEdge: event.clientX - bounds.left,
        mainWidth: bounds.width,
        wasOpen: sidebarOpen,
        path,
        horizontal: false,
        ignored: false,
        ignoredChecked: false,
        direction: 0,
        previewActive: false,
        preview: null,
        lastMoveX: event.clientX,
        lastMoveY: event.clientY,
        lastMoveTime: event.timeStamp,
        samples: [{ x: event.clientX, time: event.timeStamp }],
      };
      attachTouchMove();
    };
    const onPointerMove = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId || swipe.ignored) return;
      const dx = event.clientX - swipe.startX;
      const dy = event.clientY - swipe.startY;
      const state = sidebarStateRef.current;
      if (!swipe.horizontal) {
        if (swipeAxisLocked(dx, dy)) {
          if (!swipe.ignoredChecked) {
            swipe.ignoredChecked = true;
            swipe.ignored = swipe.wasOpen
              ? isIgnoredCloseSwipePath(swipe.path)
              : isIgnoredSwipePath(swipe.path);
            if (swipe.ignored) {
              detachTouchMove();
              return;
            }
          }
          if (!swipe.wasOpen) {
            if (dx > 0 && swipe.startFromLeftEdge <= openEdgeZoneWidth(swipe.mainWidth)) {
              swipe.direction = 1;
            } else if (dx < 0) {
              swipe.direction = -1;
            } else {
              swipe.ignored = true;
              detachTouchMove();
              return;
            }
          } else {
            if (!state.isMobile || dx >= 0) {
              swipe.ignored = true;
              detachTouchMove();
              return;
            }
            swipe.direction = -1;
          }
          swipe.horizontal = true;
          if (state.isMobile) {
            swipe.previewActive = true;
            if (!swipe.wasOpen) state.setOpenMobile(true);
          }
        } else if (Math.abs(dy) >= SWIPE_AXIS_LOCK_DISTANCE && Math.abs(dy) > Math.abs(dx)) {
          swipe.ignored = true;
          detachTouchMove();
          return;
        }
      }
      swipe.lastMoveX = event.clientX;
      swipe.lastMoveY = event.clientY;
      swipe.lastMoveTime = event.timeStamp;
      recordVelocitySample(swipe, event.clientX, event.timeStamp);
      if (swipe.previewActive) applyPreview(swipe, dx);
    };
    const flickCommits = (swipe: SwipeState, event: PointerEvent): boolean => {
      const distance = swipe.direction * (event.clientX - swipe.startX);
      if (distance < FLICK_MIN_DISTANCE) return false;
      // Use the rolling ~120ms sample window: mobile pointerup often duplicates the final move X.
      const oldest = swipe.samples[0];
      if (!oldest) return false;
      const latest = swipe.samples.at(-1)!;
      const refX = event.timeStamp - oldest.time > 0 ? event.clientX : latest.x;
      const refTime = event.timeStamp - oldest.time > 0 ? event.timeStamp : latest.time;
      const elapsed = refTime - oldest.time;
      if (elapsed <= 0) return false;
      const velocity = (swipe.direction * (refX - oldest.x)) / elapsed;
      return velocity >= FLICK_MIN_VELOCITY_PX_PER_MS;
    };
    const onPointerUp = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId) return;
      swipeRef.current = null;
      detachTouchMove();
      if (swipe.ignored || !swipe.horizontal) return;
      const dx = event.clientX - swipe.startX;
      const dy = event.clientY - swipe.startY;
      const dominated = Math.abs(dx) >= SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy);
      if (!swipe.wasOpen) {
        const distance = swipe.direction * dx;
        const commits =
          dominated && (distance >= SWIPE_TRIGGER_DISTANCE || flickCommits(swipe, event));
        if (swipe.previewActive) {
          event.stopPropagation();
          event.preventDefault();
          engageClickGuard();
          if (commits) settleSheetPreviewOpen(swipe.preview);
          else settleClosed(swipe);
          return;
        }
        if (!commits) return;
        const state = sidebarStateRef.current;
        if (state.isMobile) state.setOpenMobile(true);
        else state.setOpen(true);
        return;
      }
      const commits =
        dominated &&
        (isSidebarCloseSwipe(dx, dy) || (dx <= -FLICK_MIN_DISTANCE && flickCommits(swipe, event)));
      if (!swipe.previewActive) return;
      event.stopPropagation();
      event.preventDefault();
      engageClickGuard();
      if (commits) settleClosed(swipe);
      else settleSheetPreviewOpen(swipe.preview);
    };
    const onPointerCancel = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId) return;
      swipeRef.current = null;
      detachTouchMove();
      if (!swipe.previewActive) return;
      const lastDx = swipe.lastMoveX - swipe.startX;
      const lastDy = swipe.lastMoveY - swipe.startY;
      const dominated = Math.abs(lastDx) >= SWIPE_HORIZONTAL_DOMINANCE * Math.abs(lastDy);
      if (swipe.wasOpen) {
        const shouldClose = dominated && isSidebarCloseSwipe(lastDx, lastDy);
        if (shouldClose) settleClosed(swipe);
        else settleSheetPreviewOpen(swipe.preview);
      } else {
        const shouldOpen = dominated && swipe.direction * lastDx >= SWIPE_TRIGGER_DISTANCE;
        if (shouldOpen) settleSheetPreviewOpen(swipe.preview);
        else settleClosed(swipe);
      }
    };

    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerUp, { capture: true });
    window.addEventListener("pointercancel", onPointerCancel, { capture: true });
    return () => {
      detachTouchMove();
      clearClickGuard();
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("pointerup", onPointerUp, { capture: true });
      window.removeEventListener("pointercancel", onPointerCancel, { capture: true });
    };
  }, [enabled]);

  return null;
}
