import { useEffect, useRef } from "react";

import { useJonLabEnabled } from "../hooks/useJonLabs";
import {
  applySheetSlideProgress,
  browserBackEdgeDeadZonePx,
  canStartLeftSidebarOpenSwipe,
  classifySwipeAxis,
  clearSheetSlideStyles,
  createSwipeClickGuard,
  isBlockedCloseSwipePath,
  isBlockedOpenSwipePath,
  openSidebarZoneMaxX,
  pushVelocitySample,
  resolveSheetBackdrop,
  settleSheetSlideClosed,
  settleSheetSlideOpen,
  shouldCommitHorizontalSwipe,
  SWIPE_HORIZONTAL_DOMINANCE,
  SWIPE_PINCH_ZOOM_GUARD,
  SWIPE_SHEET_CLOSE_SETTLE_MS,
  SWIPE_TRIGGER_DISTANCE_PX,
  type SheetSlideTarget,
  type VelocitySample,
} from "../lib/mobileSwipeEngine";
import { useSidebar } from "./ui/sidebar";

type SwipeState = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startFromLeftEdge: number;
  readonly mainWidth: number;
  readonly edgeDeadZonePx: number;
  readonly wasOpen: boolean;
  readonly path: readonly EventTarget[];
  horizontal: boolean;
  ignored: boolean;
  previewActive: boolean;
  preview: SheetSlideTarget | null;
  lastMoveX: number;
  lastMoveY: number;
  lastMoveTime: number;
  samples: VelocitySample[];
};

/** How far from the main content's left edge a rightward opening swipe may start. */
export function openEdgeZoneWidth(mainWidth: number): number {
  return openSidebarZoneMaxX(mainWidth);
}

/**
 * Whether a rightward touch drag far enough along X opens the left sidebar.
 * Starts past the OS left-edge dead zone and inside the left-to-center start zone,
 * with horizontal travel dominating vertical scroll.
 */
export function isSidebarSwipe(
  dx: number,
  dy: number,
  startFromLeftEdge: number,
  mainWidth = 0,
  edgeDeadZonePx = 0,
): boolean {
  if (dx < SWIPE_TRIGGER_DISTANCE_PX || Math.abs(dx) < SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy)) {
    return false;
  }
  return canStartLeftSidebarOpenSwipe({
    dx,
    startFromLeftEdge,
    mainWidth,
    edgeDeadZonePx,
  });
}

/** Whether a leftward touch drag far enough along X closes an open sidebar. */
export function isSidebarCloseSwipe(dx: number, dy: number): boolean {
  return (
    dx <= -SWIPE_TRIGGER_DISTANCE_PX && Math.abs(dx) >= SWIPE_HORIZONTAL_DOMINANCE * Math.abs(dy)
  );
}

function mainContentBounds(): { left: number; width: number } {
  const main = document.querySelector('[data-slot="sidebar-inset"]');
  if (!main) return { left: 0, width: window.innerWidth };
  const rect = main.getBoundingClientRect();
  return { left: rect.left, width: rect.width };
}

function findLeftSidebarPopup(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="sidebar"][data-mobile="true"]');
}

function findSheetPreview(): SheetSlideTarget | null {
  const popup = findLeftSidebarPopup();
  if (!popup) return null;
  return {
    popup,
    backdrop: resolveSheetBackdrop(popup),
    width: popup.offsetWidth || window.innerWidth,
  };
}

/**
 * Touch swipes for the left sidebar: right from the left zone opens, left closes.
 * Never steals horizontal scrollers, overlays, composer, terminal, or pinch zoom.
 */
export function ChatSwipeSidebar() {
  const enabled = useJonLabEnabled("chat-swipe-sidebar");
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  const sidebarStateRef = useRef({ isMobile, open, openMobile, setOpen, setOpenMobile });
  const swipeRef = useRef<SwipeState | null>(null);
  const pendingCleanupRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    onTransitionEnd: ((event: TransitionEvent) => void) | null;
    preview: SheetSlideTarget;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest sidebar state readable from long-lived gesture listeners without tearing down mid-drag
  useEffect(() => {
    sidebarStateRef.current = { isMobile, open, openMobile, setOpen, setOpenMobile };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window touch/pointer listeners track drawer swipes outside React state
  useEffect(() => {
    if (!enabled) return;

    const clickGuard = createSwipeClickGuard();

    const flushPendingCleanup = () => {
      const pending = pendingCleanupRef.current;
      if (!pending) return;
      pendingCleanupRef.current = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (pending.onTransitionEnd !== null) {
        pending.preview.popup.removeEventListener("transitionend", pending.onTransitionEnd);
      }
      clearSheetSlideStyles(pending.preview);
    };

    const schedulePreviewCleanup = (preview: SheetSlideTarget) => {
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
        timer: setTimeout(finish, SWIPE_SHEET_CLOSE_SETTLE_MS),
      };
    };

    const applyPreview = (swipe: SwipeState, dx: number) => {
      if (swipe.preview === null || swipe.preview.width === 0) swipe.preview = findSheetPreview();
      const preview = swipe.preview;
      if (!preview || preview.width === 0) return;
      const revealed = swipe.wasOpen
        ? preview.width - Math.min(preview.width, Math.max(0, -dx))
        : Math.min(preview.width, Math.max(0, dx));
      applySheetSlideProgress(preview, "left", revealed);
    };

    const settleClosed = (swipe: SwipeState) => {
      settleSheetSlideClosed({
        target: swipe.preview,
        side: "left",
        close: () => sidebarStateRef.current.setOpenMobile(false),
        onScheduleCleanup: schedulePreviewCleanup,
      });
      if (!swipe.preview) flushPendingCleanup();
    };

    let touchMoveAttached = false;
    const detachTouchMove = () => {
      if (!touchMoveAttached) return;
      touchMoveAttached = false;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
    };

    const cancelActiveSwipe = () => {
      const swipe = swipeRef.current;
      swipeRef.current = null;
      detachTouchMove();
      if (!swipe || !swipe.previewActive) return;
      if (swipe.wasOpen) settleSheetSlideOpen(swipe.preview);
      else settleClosed(swipe);
    };

    const updateMove = (
      clientX: number,
      clientY: number,
      timeStamp: number,
      fromTouch: boolean,
    ) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.ignored) return false;
      const dx = clientX - swipe.startX;
      const dy = clientY - swipe.startY;
      const state = sidebarStateRef.current;

      if (!swipe.horizontal) {
        const decision = classifySwipeAxis(dx, dy);
        if (decision === "pending") return false;
        if (decision === "vertical") {
          swipe.ignored = true;
          detachTouchMove();
          return false;
        }
        if (!swipe.wasOpen) {
          if (
            !canStartLeftSidebarOpenSwipe({
              dx,
              startFromLeftEdge: swipe.startFromLeftEdge,
              mainWidth: swipe.mainWidth,
              edgeDeadZonePx: swipe.edgeDeadZonePx,
            })
          ) {
            swipe.ignored = true;
            detachTouchMove();
            return false;
          }
        } else if (!state.isMobile || dx >= 0) {
          swipe.ignored = true;
          detachTouchMove();
          return false;
        }
        swipe.horizontal = true;
        if (state.isMobile) {
          swipe.previewActive = true;
          if (!swipe.wasOpen) state.setOpenMobile(true);
        }
      }

      swipe.lastMoveX = clientX;
      swipe.lastMoveY = clientY;
      swipe.lastMoveTime = timeStamp;
      pushVelocitySample(swipe.samples, clientX, timeStamp);
      if (swipe.previewActive && (fromTouch || !touchMoveAttached)) {
        applyPreview(swipe, dx);
      }
      return true;
    };

    const onTouchMove = (event: TouchEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.ignored) return;
      if (event.touches.length !== 1) {
        // Multi-touch (pinch zoom) must cancel and release state completely so swipes never wedge.
        cancelActiveSwipe();
        return;
      }
      const touch = event.touches[0]!;
      const locked = updateMove(touch.clientX, touch.clientY, event.timeStamp, true);
      if (locked && event.cancelable) {
        event.preventDefault();
      }
    };

    const attachTouchMove = () => {
      if (touchMoveAttached) return;
      touchMoveAttached = true;
      window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    };

    const settleGesture = (endX: number, endY: number, endTime: number, stopEvent?: Event) => {
      const swipe = swipeRef.current;
      if (swipe === null) return;
      swipeRef.current = null;
      detachTouchMove();
      if (swipe.ignored || !swipe.horizontal) return;
      const dx = endX - swipe.startX;
      const dy = endY - swipe.startY;
      const direction: 1 | -1 = swipe.wasOpen ? -1 : 1;
      const commits = shouldCommitHorizontalSwipe({
        dx,
        dy,
        direction,
        samples: swipe.samples,
        endX,
        endTime,
      });

      if (!swipe.wasOpen) {
        if (swipe.previewActive) {
          stopEvent?.stopPropagation();
          if (stopEvent?.cancelable) stopEvent.preventDefault();
          clickGuard.engage();
          if (commits) settleSheetSlideOpen(swipe.preview);
          else settleClosed(swipe);
          return;
        }
        if (!commits) return;
        const state = sidebarStateRef.current;
        if (state.isMobile) state.setOpenMobile(true);
        else state.setOpen(true);
        return;
      }

      if (!swipe.previewActive) return;
      stopEvent?.stopPropagation();
      if (stopEvent?.cancelable) stopEvent.preventDefault();
      clickGuard.engage();
      if (commits) settleClosed(swipe);
      else settleSheetSlideOpen(swipe.preview);
    };

    const onPointerDown = (event: PointerEvent) => {
      clickGuard.clear();
      if (event.pointerType !== "touch" || swipeRef.current !== null) return;
      if ((window.visualViewport?.scale ?? 1) > SWIPE_PINCH_ZOOM_GUARD) return;
      if (!document.querySelector("[data-app-sidebar]")) return;

      const state = sidebarStateRef.current;
      const sidebarOpen = state.isMobile ? state.openMobile : state.open;
      const path = event.composedPath();

      if (sidebarOpen) {
        if (!state.isMobile) return;
        const popup = findLeftSidebarPopup();
        const viewport = popup?.closest('[data-slot="sheet-viewport"]') ?? null;
        const backdrop = popup ? resolveSheetBackdrop(popup) : null;
        const inLeftSheet =
          (popup !== null && path.includes(popup)) ||
          (backdrop !== null && path[0] === backdrop) ||
          (viewport !== null && path[0] === viewport);
        if (!inLeftSheet || isBlockedCloseSwipePath(path, popup)) return;
      } else {
        const bounds = mainContentBounds();
        const startFromLeftEdge = event.clientX - bounds.left;
        const edgeDeadZonePx = browserBackEdgeDeadZonePx();
        if (
          startFromLeftEdge < edgeDeadZonePx ||
          startFromLeftEdge > openSidebarZoneMaxX(bounds.width)
        ) {
          return;
        }
        if (isBlockedOpenSwipePath(path)) return;
      }

      flushPendingCleanup();
      const bounds = mainContentBounds();
      swipeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startFromLeftEdge: event.clientX - bounds.left,
        mainWidth: bounds.width,
        edgeDeadZonePx: browserBackEdgeDeadZonePx(),
        wasOpen: sidebarOpen,
        path,
        horizontal: false,
        ignored: false,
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
      updateMove(event.clientX, event.clientY, event.timeStamp, false);
    };

    const onPointerUp = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId) return;
      settleGesture(event.clientX, event.clientY, event.timeStamp, event);
    };

    const onPointerCancel = (event: PointerEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || swipe.pointerId !== event.pointerId) return;
      // On touch-action: auto Chromium may cancel the pointer while touchmove continues;
      // let touchend/touchcancel settle once horizontal tracking is active.
      if (swipe.horizontal && touchMoveAttached) return;
      settleGesture(swipe.lastMoveX, swipe.lastMoveY, swipe.lastMoveTime);
    };

    const onTouchEnd = (event: TouchEvent) => {
      const swipe = swipeRef.current;
      if (swipe === null || event.touches.length > 0) return;
      const touch = event.changedTouches[0];
      if (!touch) {
        settleGesture(swipe.lastMoveX, swipe.lastMoveY, swipe.lastMoveTime);
        return;
      }
      settleGesture(touch.clientX, touch.clientY, event.timeStamp);
    };

    const onTouchCancel = () => {
      const swipe = swipeRef.current;
      if (swipe === null) return;
      settleGesture(swipe.lastMoveX, swipe.lastMoveY, swipe.lastMoveTime);
    };

    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerUp, { capture: true });
    window.addEventListener("pointercancel", onPointerCancel, { capture: true });
    window.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });
    return () => {
      detachTouchMove();
      clickGuard.clear();
      flushPendingCleanup();
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("pointerup", onPointerUp, { capture: true });
      window.removeEventListener("pointercancel", onPointerCancel, { capture: true });
      window.removeEventListener("touchend", onTouchEnd, { capture: true });
      window.removeEventListener("touchcancel", onTouchCancel, { capture: true });
    };
  }, [enabled]);

  return null;
}
