import { T } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { hasHorizontalScroller } from "./HistorySwipeNavigation";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";

const RIGHT_SWIPE_AXIS_LOCK_PX = 12;
const RIGHT_SWIPE_DOMINANCE = 2;
const RIGHT_SWIPE_CLOSE_DISTANCE_PX = 80;
const RIGHT_SWIPE_FLICK_MIN_PX = 36;
const RIGHT_SWIPE_FLICK_VELOCITY = 0.45;
const RIGHT_SWIPE_SETTLE_MS = 280;

function isIgnoredRightSwipePath(path: readonly EventTarget[], popup: HTMLElement): boolean {
  const insidePopup: EventTarget[] = [];
  for (const node of path) {
    if (node === popup) break;
    insidePopup.push(node);
    if (!(node instanceof Element)) continue;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true;
    if (
      node.matches(
        '[role="menu"], [role="listbox"], [role="slider"], [data-slot="slider"], [data-slot="combobox-popup"], [data-preview-viewport], [data-server-browser-surface], [contenteditable="true"], canvas',
      )
    ) {
      return true;
    }
  }
  return hasHorizontalScroller(insidePopup);
}

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const onCloseRef = useRef(props.onClose);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest close callback accessible to touch gesture listeners
  useEffect(() => {
    onCloseRef.current = props.onClose;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches rightward swipe-to-close gesture on the open mobile right-panel sheet
  useEffect(() => {
    if (!props.open || !popup) return;
    const viewport = popup.closest('[data-slot="sheet-viewport"]');
    const backdrop =
      viewport?.parentElement?.querySelector<HTMLElement>(
        ':scope > [data-slot="sheet-backdrop"]',
      ) ??
      (viewport?.previousElementSibling instanceof HTMLElement
        ? viewport.previousElementSibling
        : null);
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearStyles = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      popup.style.transition = "";
      popup.style.translate = "";
      popup.style.transform = "";
      popup.style.opacity = "";
      if (backdrop) {
        backdrop.style.transition = "";
        backdrop.style.opacity = "";
      }
    };
    type Drag = {
      pointerId: number;
      startX: number;
      startY: number;
      width: number;
      path: readonly EventTarget[];
      horizontal: boolean;
      ignored: boolean;
      samples: Array<{ x: number; time: number }>;
    };
    let drag: Drag | null = null;
    let touchMoveAttached = false;
    const applyDrag = (current: Drag, clientX: number, timeStamp: number) => {
      const dx = clientX - current.startX;
      current.samples.push({ x: clientX, time: timeStamp });
      const cutoff = timeStamp - 120;
      while (current.samples.length > 2 && current.samples[0]!.time < cutoff) {
        current.samples.shift();
      }
      const offset = Math.max(0, Math.min(current.width, dx));
      popup.style.transition = "none";
      popup.style.translate = "none";
      popup.style.transform = `translate3d(${offset}px, 0, 0)`;
      if (backdrop) {
        backdrop.style.transition = "none";
        backdrop.style.opacity = String(1 - offset / current.width);
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!drag || drag.ignored) return;
      if (event.touches.length !== 1) {
        drag.ignored = true;
        detachTouchMove();
        clearStyles();
        return;
      }
      const touch = event.touches[0]!;
      const dx = touch.clientX - drag.startX;
      const dy = touch.clientY - drag.startY;
      if (drag.horizontal) {
        if (event.cancelable) event.preventDefault();
        applyDrag(drag, touch.clientX, event.timeStamp);
        return;
      }
      if (Math.abs(dy) >= RIGHT_SWIPE_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx)) {
        drag.ignored = true;
        detachTouchMove();
        return;
      }
      if (
        Math.max(Math.abs(dx), Math.abs(dy)) >= RIGHT_SWIPE_AXIS_LOCK_PX &&
        Math.abs(dx) >= RIGHT_SWIPE_DOMINANCE * Math.abs(dy)
      ) {
        if (dx <= 0 || isIgnoredRightSwipePath(drag.path, popup)) {
          drag.ignored = true;
          detachTouchMove();
          return;
        }
        drag.horizontal = true;
        if (event.cancelable) event.preventDefault();
        applyDrag(drag, touch.clientX, event.timeStamp);
      }
    };
    const detachTouchMove = () => {
      if (!touchMoveAttached) return;
      touchMoveAttached = false;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
    };
    const settleDrag = (clientX: number, timeStamp: number, cancelled: boolean) => {
      if (!drag) return;
      const current = drag;
      drag = null;
      detachTouchMove();
      if (current.ignored || !current.horizontal) return;
      const last = current.samples.at(-1)!;
      const endX = cancelled ? last.x : clientX;
      const endTime = cancelled ? last.time : timeStamp;
      const dx = endX - current.startX;
      const oldest = current.samples[0]!;
      const elapsed = endTime - oldest.time;
      const velocity = elapsed > 0 ? (endX - oldest.x) / elapsed : 0;
      const shouldClose =
        dx >= RIGHT_SWIPE_CLOSE_DISTANCE_PX ||
        (dx >= RIGHT_SWIPE_FLICK_MIN_PX && velocity >= RIGHT_SWIPE_FLICK_VELOCITY);
      popup.style.transition = "";
      popup.style.translate = "";
      void popup.offsetWidth;
      if (shouldClose) {
        popup.style.transform = `translate3d(${current.width}px, 0, 0)`;
        popup.style.opacity = "0";
        if (backdrop) {
          backdrop.style.transition = "";
          backdrop.style.opacity = "0";
        }
        onCloseRef.current();
        settleTimer = setTimeout(clearStyles, RIGHT_SWIPE_SETTLE_MS);
      } else {
        popup.style.transform = "";
        popup.style.opacity = "";
        if (backdrop) {
          backdrop.style.transition = "";
          backdrop.style.opacity = "";
        }
      }
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (!drag || event.touches.length > 0) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      settleDrag(touch.clientX, event.timeStamp, false);
    };
    const onTouchCancel = (event: TouchEvent) => {
      if (!drag) return;
      const last = drag.samples.at(-1)!;
      settleDrag(last.x, event.timeStamp, true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || drag !== null) return;
      const path = event.composedPath();
      if (!path.includes(popup) && path[0] !== backdrop && path[0] !== viewport) return;
      clearStyles();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        width: popup.offsetWidth || window.innerWidth,
        path,
        horizontal: false,
        ignored: false,
        samples: [{ x: event.clientX, time: event.timeStamp }],
      };
      if (!touchMoveAttached) {
        touchMoveAttached = true;
        window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || drag.pointerId !== event.pointerId || drag.ignored) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.horizontal) {
        if (Math.abs(dy) >= RIGHT_SWIPE_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx)) {
          drag.ignored = true;
          detachTouchMove();
          return;
        }
        if (
          Math.max(Math.abs(dx), Math.abs(dy)) >= RIGHT_SWIPE_AXIS_LOCK_PX &&
          Math.abs(dx) >= RIGHT_SWIPE_DOMINANCE * Math.abs(dy)
        ) {
          if (dx <= 0 || isIgnoredRightSwipePath(drag.path, popup)) {
            drag.ignored = true;
            detachTouchMove();
            return;
          }
          drag.horizontal = true;
        } else {
          return;
        }
      }
      applyDrag(drag, event.clientX, event.timeStamp);
    };
    const finish = (event: PointerEvent, cancelled: boolean) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      // On touch-action: auto Chromium may cancel the pointer while touchmove continues;
      // let touchend settle once horizontal tracking is active.
      if (cancelled && drag.horizontal) return;
      settleDrag(event.clientX, event.timeStamp, cancelled);
    };
    const onPointerUp = (event: PointerEvent) => finish(event, false);
    const onPointerCancel = (event: PointerEvent) => finish(event, true);
    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerUp, { capture: true });
    window.addEventListener("pointercancel", onPointerCancel, { capture: true });
    window.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });
    return () => {
      detachTouchMove();
      clearStyles();
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("pointerup", onPointerUp, { capture: true });
      window.removeEventListener("pointercancel", onPointerCancel, { capture: true });
      window.removeEventListener("touchend", onTouchEnd, { capture: true });
      window.removeEventListener("touchcancel", onTouchCancel, { capture: true });
    };
  }, [popup, props.open]);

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
        className="w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0 touch-pan-y wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]"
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
