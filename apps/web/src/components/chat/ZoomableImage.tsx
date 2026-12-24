import { useGT } from "gt-react";
import {
  createContext,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";

import {
  onWindowControlsOverlayGeometryChange,
  windowControlsOverlayHeight,
} from "../../lib/windowControlsOverlay";

import { cn } from "~/lib/utils";
import { AttachmentImage } from "../media/AttachmentImage";
import { cancelDetachedImage } from "../media/cancelDetachedImage";

const MAX_ZOOM = 8;

// Subtract the caption strip, matching dialog CSS's --native-titlebar-height.
function readViewerSize() {
  return { width: window.innerWidth, height: window.innerHeight - windowControlsOverlayHeight() };
}

let viewerSize: ReturnType<typeof readViewerSize> | null = null;

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function getViewerSize() {
  const next = readViewerSize();
  if (next.width !== viewerSize?.width || next.height !== viewerSize.height) viewerSize = next;
  return viewerSize;
}

function subscribeViewerSize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  // Fullscreen caption-strip changes may not emit resize.
  const stopOverlayListener = onWindowControlsOverlayGeometryChange(onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    stopOverlayListener();
  };
}

/** The shown image's natural size, for an overlay drawn in its pixel space. */
export const ZoomableImageNaturalSize = createContext({ width: 0, height: 0 });

export interface ZoomableImageHandle {
  pan: (key: string) => boolean;
  isZoomed: () => boolean;
  resetZoom: () => void;
}

const TOUCH_DOUBLE_TAP_MS = 300;
const TOUCH_DOUBLE_TAP_DISTANCE_PX = 32;

function touchDistance(first: Touch, second: Touch): number {
  return Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
}

function touchMidpoint(first: Touch, second: Touch): { x: number; y: number } {
  return {
    x: (first.clientX + second.clientX) / 2,
    y: (first.clientY + second.clientY) / 2,
  };
}

export function ZoomableImage({
  src,
  name,
  mimeType,
  onError,
  onZoomChange,
  overlay,
  ref,
}: {
  src: string;
  name: string;
  mimeType?: string | undefined;
  onError: () => void;
  onZoomChange?: ((zoom: number) => void) | undefined;
  /** Covers the image at its fitted size; zoom and pan are off while it is shown. */
  overlay?: ReactNode;
  ref?: Ref<ZoomableImageHandle>;
}) {
  const gt = useGT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const viewerSize = useSyncExternalStore(subscribeViewerSize, getViewerSize);
  const [zoomState, setZoom] = useState(1);
  const zoom = overlay ? 1 : zoomState;
  const zoomRef = useRef(1);
  const onZoomChangeStable = useStableCallback((next: number) => {
    onZoomChange?.(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest zoom value readable by long-lived touch/wheel listeners
  useLayoutEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  // A resized viewer width (orientation/window resize) refits the image; mobile address-bar
  // height changes must not reset the user's pinch zoom mid-pan.
  const [zoomViewerWidth, setZoomViewerWidth] = useState(viewerSize.width);
  if (Math.abs(zoomViewerWidth - viewerSize.width) > 2) {
    setZoomViewerWidth(viewerSize.width);
    setZoom(1);
    onZoomChange?.(1);
  }
  const dragRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const lastTouchTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  // In short windows, move the image down to make room for the toolbar without shrinking it as much.
  const toolbarSpace = overlay && viewerSize.width < 768 ? 128 : 0;
  const availableHeight = viewerSize.height - 160 - toolbarSpace;
  const toolbarOffset = Math.min(toolbarSpace, Math.max(0, 100 - availableHeight));
  const fittedHeight = Math.min(viewerSize.height * 0.86, availableHeight + toolbarOffset);
  const maxHeight = Math.max(1, fittedHeight);
  // A vector scales without loss, and an SVG without width and height reports a tiny default size.
  const fit = Math.min(
    mimeType === "image/svg+xml" ? Infinity : 1,
    (viewerSize.width * 0.92 - (viewerSize.width >= 640 ? 96 : 0)) / (naturalSize.width || 1),
    maxHeight / (naturalSize.height || 1),
  );
  const width = naturalSize.width * fit * zoom;
  const height = naturalSize.height * fit * zoom;

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const currentZoom = zoomRef.current;
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next));
    if (!viewport || overlay || currentZoom === clamped) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / currentZoom;
    const anchorY = (viewport.scrollTop + y) / currentZoom;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    zoomRef.current = clamped;
    onZoomChangeStable(clamped);
    // The new size must be laid out before the scroll position can keep the anchor in place.
    flushSync(() => setZoom(clamped));
    const resized = viewport.getBoundingClientRect();
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left);
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top);
  };

  useImperativeHandle(
    ref,
    () => ({
      pan(key) {
        const viewport = viewportRef.current;
        if (!viewport || zoom <= 1) return false;
        // A vertical scrollbar alone must not swallow gallery navigation.
        if (
          (key === "ArrowLeft" || key === "ArrowRight") &&
          viewport.scrollWidth <= viewport.offsetWidth
        )
          return false;
        switch (key) {
          case "ArrowLeft":
            viewport.scrollLeft -= 40;
            break;
          case "ArrowRight":
            viewport.scrollLeft += 40;
            break;
          case "ArrowUp":
            viewport.scrollTop -= 40;
            break;
          case "ArrowDown":
            viewport.scrollTop += 40;
            break;
          default:
            return false;
        }
        return true;
      },
      isZoomed() {
        return zoomRef.current > 1.01;
      },
      resetZoom() {
        changeZoom(1);
      },
    }),
    [zoom],
  );

  const attachViewport = (viewport: HTMLDivElement) => {
    viewportRef.current = viewport;
    setMounted(true);
    // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow scrolling.
    // React's onWheel is passive and cannot stop the browser's own page zoom.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoomRef.current * Math.exp(-delta * 0.01), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    // Prevent iOS Safari native document pinch-zoom inside the image viewer so
    // zooming a photo can never trap the outer PWA page zoomed in.
    const preventSafariGesture = (event: Event) => {
      if (event.cancelable) event.preventDefault();
    };
    let pinch: { startDistance: number; startZoom: number } | null = null;
    let touchPan: {
      startX: number;
      startY: number;
      scrollLeft: number;
      scrollTop: number;
      moved: boolean;
    } | null = null;
    let tapCandidate: { x: number; y: number; time: number; moved: boolean } | null = null;

    const onTouchStart = (event: TouchEvent) => {
      lastPointerTypeRef.current = "touch";
      if (event.touches.length === 2) {
        const first = event.touches[0]!;
        const second = event.touches[1]!;
        const distance = touchDistance(first, second);
        if (distance > 0) {
          pinch = { startDistance: distance, startZoom: zoomRef.current };
          touchPan = null;
          tapCandidate = null;
          suppressClickRef.current = true;
          if (event.cancelable) event.preventDefault();
        }
        return;
      }
      if (event.touches.length === 1) {
        const touch = event.touches[0]!;
        pinch = null;
        tapCandidate = {
          x: touch.clientX,
          y: touch.clientY,
          time: performance.now(),
          moved: false,
        };
        if (zoomRef.current > 1.01) {
          touchPan = {
            startX: touch.clientX,
            startY: touch.clientY,
            scrollLeft: viewport.scrollLeft,
            scrollTop: viewport.scrollTop,
            moved: false,
          };
        } else {
          touchPan = null;
        }
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length === 2 && pinch) {
        if (event.cancelable) event.preventDefault();
        const first = event.touches[0]!;
        const second = event.touches[1]!;
        const distance = touchDistance(first, second);
        if (distance > 0) {
          const nextZoom = pinch.startZoom * (distance / pinch.startDistance);
          changeZoom(nextZoom, touchMidpoint(first, second));
        }
        return;
      }
      if (event.touches.length === 1) {
        const touch = event.touches[0]!;
        if (
          tapCandidate &&
          Math.hypot(touch.clientX - tapCandidate.x, touch.clientY - tapCandidate.y) > 8
        ) {
          tapCandidate.moved = true;
        }
        if (touchPan && zoomRef.current > 1.01) {
          if (event.cancelable) event.preventDefault();
          const dx = touch.clientX - touchPan.startX;
          const dy = touch.clientY - touchPan.startY;
          if (Math.hypot(dx, dy) > 4) {
            touchPan.moved = true;
            suppressClickRef.current = true;
          }
          viewport.scrollLeft = touchPan.scrollLeft - dx;
          viewport.scrollTop = touchPan.scrollTop - dy;
        }
      }
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinch = null;
      }
      if (event.touches.length === 1 && zoomRef.current > 1.01) {
        // Transition smoothly from 2-finger pinch to 1-finger pan without stranding the finger.
        const remaining = event.touches[0]!;
        touchPan = {
          startX: remaining.clientX,
          startY: remaining.clientY,
          scrollLeft: viewport.scrollLeft,
          scrollTop: viewport.scrollTop,
          moved: true,
        };
        tapCandidate = null;
        return;
      }
      if (event.touches.length === 0) {
        const completedTap = tapCandidate;
        tapCandidate = null;
        touchPan = null;
        if (completedTap && !completedTap.moved) {
          const previousTap = lastTouchTapRef.current;
          const now = completedTap.time;
          if (
            previousTap &&
            now - previousTap.time <= TOUCH_DOUBLE_TAP_MS &&
            Math.hypot(completedTap.x - previousTap.x, completedTap.y - previousTap.y) <=
              TOUCH_DOUBLE_TAP_DISTANCE_PX
          ) {
            lastTouchTapRef.current = null;
            suppressClickRef.current = true;
            changeZoom(zoomRef.current > 1.01 ? 1 : 2, { x: completedTap.x, y: completedTap.y });
          } else {
            lastTouchTapRef.current = { time: now, x: completedTap.x, y: completedTap.y };
          }
        }
      }
    };
    const onTouchCancel = () => {
      pinch = null;
      touchPan = null;
      tapCandidate = null;
    };

    viewport.addEventListener("wheel", wheel, { passive: false });
    viewport.addEventListener("touchstart", onTouchStart, { passive: false });
    viewport.addEventListener("touchmove", onTouchMove, { passive: false });
    viewport.addEventListener("touchend", onTouchEnd, { passive: true });
    viewport.addEventListener("touchcancel", onTouchCancel, { passive: true });
    viewport.addEventListener("gesturestart", preventSafariGesture, { passive: false });
    viewport.addEventListener("gesturechange", preventSafariGesture, { passive: false });
    viewport.addEventListener("gestureend", preventSafariGesture, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", onTouchEnd);
      viewport.removeEventListener("touchcancel", onTouchCancel);
      viewport.removeEventListener("gesturestart", preventSafariGesture);
      viewport.removeEventListener("gesturechange", preventSafariGesture);
      viewport.removeEventListener("gestureend", preventSafariGesture);
      viewportRef.current = null;
    };
  };

  return (
    <div className={cn("relative min-w-0")} style={{ marginTop: toolbarOffset }}>
      <div
        ref={attachViewport}
        role="region"
        aria-label={gt`${{ name }}, zoomable image`}
        aria-description={gt`Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.`}
        tabIndex={0}
        className="max-w-[var(--media-width)] overflow-auto overscroll-contain touch-none rounded-lg bg-background shadow-2xl ring-1 ring-border/70 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
        style={{
          width: width || undefined,
          height: height || undefined,
          maxHeight,
          cursor: zoom > 1 ? (dragging ? "grabbing" : "grab") : "zoom-in",
        }}
        onClick={(event) => {
          // Pointer capture emits a click after dragging; on touch, double-tap toggles zoom
          // so a single accidental tap never leaves the photo unexpectedly zoomed in.
          if (suppressClickRef.current || event.detail > 1) return;
          if (lastPointerTypeRef.current === "touch") return;
          changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!event.repeat) changeZoom(zoom > 1 ? 1 : 2);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            changeZoom(zoom * 1.5);
          } else if (event.key === "-") {
            event.preventDefault();
            changeZoom(zoom / 1.5);
          } else if (event.key === "0") {
            event.preventDefault();
            changeZoom(1);
          }
        }}
        onPointerDown={(event) => {
          lastPointerTypeRef.current = event.pointerType || "mouse";
          if (dragRef.current) return;
          suppressClickRef.current = false;
          if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
          const viewport = event.currentTarget;
          const bounds = viewport.getBoundingClientRect();
          if (
            event.clientX - bounds.left >= viewport.clientWidth ||
            event.clientY - bounds.top >= viewport.clientHeight
          )
            return;
          dragRef.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          };
          viewport.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
            suppressClickRef.current = true;
          }
          event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
          event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          dragRef.current = null;
          setDragging(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <AttachmentImage
          ref={cancelDetachedImage}
          name={name}
          mimeType={mimeType}
          // A discarded render never attaches the ref that cancels the download.
          src={mounted ? src : undefined}
          alt={name}
          draggable={false}
          className="block max-w-none select-none [-webkit-touch-callout:none] [-webkit-user-drag:none]"
          style={
            naturalSize.width ? { width, height } : { maxWidth: "var(--media-width)", maxHeight }
          }
          onLoad={(event) => {
            setNaturalSize({
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            });
          }}
          onError={onError}
        />
      </div>
      {zoom > 1.01 && !overlay ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            changeZoom(1);
          }}
          aria-label={gt`Reset zoom`}
          className="absolute bottom-3 left-1/2 z-20 -translate-x-1/2 touch-manipulation rounded-full border border-white/20 bg-black/75 px-3 py-1 text-xs font-medium text-white shadow-lg backdrop-blur-sm transition-colors hover:bg-black/90 focus-visible:outline-2 focus-visible:outline-ring"
        >
          {`${Math.round(zoom * 100)}% · `}
          {gt`Reset`}
        </button>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {gt`${{ percent: Math.round(zoom * 100) }}% zoom`}
      </span>
      {overlay && naturalSize.width ? (
        <ZoomableImageNaturalSize value={naturalSize}>{overlay}</ZoomableImageNaturalSize>
      ) : null}
    </div>
  );
}
