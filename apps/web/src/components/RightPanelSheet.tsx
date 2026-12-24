import { T } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useMediaQuery } from "../hooks/useMediaQuery";
import {
  applySheetSlideProgress,
  classifySwipeAxis,
  clearSheetSlideStyles,
  createSwipeClickGuard,
  isBlockedCloseSwipePath,
  pushVelocitySample,
  resolveSheetBackdrop,
  settleSheetSlideClosed,
  settleSheetSlideOpen,
  shouldCommitHorizontalSwipe,
  SWIPE_PINCH_ZOOM_GUARD,
  SWIPE_SHEET_CLOSE_SETTLE_MS,
  type SheetSlideTarget,
  type VelocitySample,
} from "../lib/mobileSwipeEngine";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const onCloseRef = useRef(props.onClose);
  const openRef = useRef(props.open);
  const pendingCleanupRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    onTransitionEnd: ((event: TransitionEvent) => void) | null;
    target: SheetSlideTarget;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest close callback and open state accessible to long-lived gesture listeners
  useEffect(() => {
    onCloseRef.current = props.onClose;
    openRef.current = props.open;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches rightward swipe-to-close gesture for the lifetime of the kept-mounted right panel popup so close animations settle cleanly
  useEffect(() => {
    if (!popup) return;
    const viewport = popup.closest('[data-slot="sheet-viewport"]');
    const clickGuard = createSwipeClickGuard();

    const flushPendingCleanup = () => {
      const pending = pendingCleanupRef.current;
      if (!pending) return;
      pendingCleanupRef.current = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (pending.onTransitionEnd !== null) {
        pending.target.popup.removeEventListener("transitionend", pending.onTransitionEnd);
      }
      clearSheetSlideStyles(pending.target);
    };

    const scheduleCleanup = (target: SheetSlideTarget) => {
      flushPendingCleanup();
      const finish = () => {
        if (pendingCleanupRef.current?.target === target) flushPendingCleanup();
      };
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === target.popup && event.propertyName === "transform") finish();
      };
      target.popup.addEventListener("transitionend", onTransitionEnd);
      pendingCleanupRef.current = {
        target,
        onTransitionEnd,
        timer: setTimeout(finish, SWIPE_SHEET_CLOSE_SETTLE_MS),
      };
    };

    type Drag = {
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly target: SheetSlideTarget;
      horizontal: boolean;
      ignored: boolean;
      lastMoveX: number;
      lastMoveY: number;
      lastMoveTime: number;
      samples: VelocitySample[];
    };

    let drag: Drag | null = null;
    let touchMoveAttached = false;

    const detachTouchMove = () => {
      if (!touchMoveAttached) return;
      touchMoveAttached = false;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
    };

    const cancelActiveDrag = () => {
      const current = drag;
      drag = null;
      detachTouchMove();
      if (current?.horizontal) {
        settleSheetSlideOpen(current.target);
      }
    };

    const updateMove = (
      clientX: number,
      clientY: number,
      timeStamp: number,
      fromTouch: boolean,
    ) => {
      if (!drag || drag.ignored) return false;
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      if (!drag.horizontal) {
        const decision = classifySwipeAxis(dx, dy);
        if (decision === "pending") return false;
        if (decision === "vertical" || dx <= 0) {
          drag.ignored = true;
          detachTouchMove();
          return false;
        }
        drag.horizontal = true;
      }
      drag.lastMoveX = clientX;
      drag.lastMoveY = clientY;
      drag.lastMoveTime = timeStamp;
      pushVelocitySample(drag.samples, clientX, timeStamp);
      if (fromTouch || !touchMoveAttached) {
        const revealed = drag.target.width - Math.min(drag.target.width, Math.max(0, dx));
        applySheetSlideProgress(drag.target, "right", revealed);
      }
      return true;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!drag || drag.ignored) return;
      if (event.touches.length !== 1) {
        cancelActiveDrag();
        return;
      }
      const touch = event.touches[0]!;
      const locked = updateMove(touch.clientX, touch.clientY, event.timeStamp, true);
      if (locked && event.cancelable) {
        event.preventDefault();
      }
    };

    const settleDrag = (endX: number, endY: number, endTime: number, stopEvent?: Event) => {
      if (!drag) return;
      const current = drag;
      drag = null;
      detachTouchMove();
      if (current.ignored || !current.horizontal) return;
      const dx = endX - current.startX;
      const dy = endY - current.startY;
      const shouldClose = shouldCommitHorizontalSwipe({
        dx,
        dy,
        direction: 1,
        samples: current.samples,
        endX,
        endTime,
      });
      stopEvent?.stopPropagation();
      if (stopEvent?.cancelable) stopEvent.preventDefault();
      clickGuard.engage();
      if (shouldClose) {
        settleSheetSlideClosed({
          target: current.target,
          side: "right",
          close: () => onCloseRef.current(),
          onScheduleCleanup: scheduleCleanup,
        });
      } else {
        settleSheetSlideOpen(current.target);
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      clickGuard.clear();
      if (!openRef.current || event.pointerType !== "touch" || drag !== null) return;
      if ((window.visualViewport?.scale ?? 1) > SWIPE_PINCH_ZOOM_GUARD) return;
      const backdrop = resolveSheetBackdrop(popup);
      const path = event.composedPath();
      if (!path.includes(popup) && path[0] !== backdrop && path[0] !== viewport) return;
      if (isBlockedCloseSwipePath(path, popup)) return;
      flushPendingCleanup();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        target: {
          popup,
          backdrop,
          width: popup.offsetWidth || window.innerWidth,
        },
        horizontal: false,
        ignored: false,
        lastMoveX: event.clientX,
        lastMoveY: event.clientY,
        lastMoveTime: event.timeStamp,
        samples: [{ x: event.clientX, time: event.timeStamp }],
      };
      if (!touchMoveAttached) {
        touchMoveAttached = true;
        window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!drag || drag.pointerId !== event.pointerId || drag.ignored) return;
      updateMove(event.clientX, event.clientY, event.timeStamp, false);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      settleDrag(event.clientX, event.clientY, event.timeStamp, event);
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (drag.horizontal && touchMoveAttached) return;
      settleDrag(drag.lastMoveX, drag.lastMoveY, drag.lastMoveTime);
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!drag || event.touches.length > 0) return;
      const touch = event.changedTouches[0];
      if (!touch) {
        settleDrag(drag.lastMoveX, drag.lastMoveY, drag.lastMoveTime);
        return;
      }
      settleDrag(touch.clientX, touch.clientY, event.timeStamp);
    };

    const onTouchCancel = () => {
      if (!drag) return;
      settleDrag(drag.lastMoveX, drag.lastMoveY, drag.lastMoveTime);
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
  }, [popup]);

  return (
    <Sheet
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
        if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
          return eventDetails.cancel();
        }
        props.onClose();
      }}
    >
      <SheetPopup
        ref={setPopup}
        {...(prefersReducedMotion
          ? { transitionDurationMs: 0 }
          : props.animationDurationMs > 0
            ? { transitionDurationMs: props.animationDurationMs }
            : {})}
        side="right"
        showCloseButton={false}
        keepMounted
        data-right-panel-sheet="true"
        className="w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0 wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]"
      >
        <SheetHeader className="sr-only">
          <SheetTitle>
            <T>Workspace panel</T>
          </SheetTitle>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col pt-safe pb-safe pr-safe">{props.children}</div>
      </SheetPopup>
    </Sheet>
  );
}
