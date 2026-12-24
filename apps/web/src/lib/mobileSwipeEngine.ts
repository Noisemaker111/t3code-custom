/**
 * Shared mobile touch-swipe arbitration for left/right drawers and sheets.
 * Enforces physical swipe directions, OS back-edge dead zone, and blocked paths.
 */

export const SWIPE_TRIGGER_DISTANCE_PX = 80;
const SWIPE_AXIS_LOCK_DISTANCE_PX = 12;
export const SWIPE_HORIZONTAL_DOMINANCE = 2;
const SWIPE_FLICK_MIN_DISTANCE_PX = 36;
const SWIPE_FLICK_MIN_VELOCITY_PX_PER_MS = 0.45;
const SWIPE_VELOCITY_WINDOW_MS = 120;
export const SWIPE_SHEET_CLOSE_SETTLE_MS = 280;
export const SWIPE_PINCH_ZOOM_GUARD = 1.05;

// Left-edge dead zone in mobile browser mode so iOS Safari's native Back gesture stays unblocked.
const SWIPE_BROWSER_EDGE_DEAD_ZONE_PX = 24;

// Left sidebar rightward open start zone (past edge dead zone).
const SWIPE_OPEN_ZONE_MIN_PX = 200;
const SWIPE_OPEN_ZONE_MAX_PX = 380;
const SWIPE_OPEN_ZONE_FRACTION = 0.6;

export type SwipeAxisDecision = "pending" | "horizontal" | "vertical";

export interface VelocitySample {
  readonly x: number;
  readonly time: number;
}

export function openSidebarZoneMaxX(mainWidth: number): number {
  return Math.min(
    SWIPE_OPEN_ZONE_MAX_PX,
    Math.max(SWIPE_OPEN_ZONE_MIN_PX, mainWidth * SWIPE_OPEN_ZONE_FRACTION),
  );
}

/**
 * Classifies a touch drag into pending, horizontal (owned by swipe), or vertical
 * (owned by native scrolling) using a single deterministic lock threshold.
 */
export function classifySwipeAxis(dx: number, dy: number): SwipeAxisDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (Math.max(absX, absY) < SWIPE_AXIS_LOCK_DISTANCE_PX) {
    return "pending";
  }
  if (absX >= SWIPE_HORIZONTAL_DOMINANCE * absY) {
    return "horizontal";
  }
  return "vertical";
}

/**
 * Whether a horizontal touch drag starting at `startFromLeftEdge` in a main pane
 * of `mainWidth` may open the left sidebar.
 */
export function canStartLeftSidebarOpenSwipe(input: {
  readonly dx: number;
  readonly startFromLeftEdge: number;
  readonly mainWidth: number;
  readonly edgeDeadZonePx?: number;
}): boolean {
  if (input.dx <= 0) return false;
  const deadZone = input.edgeDeadZonePx ?? 0;
  return (
    input.startFromLeftEdge >= deadZone &&
    input.startFromLeftEdge <= openSidebarZoneMaxX(input.mainWidth)
  );
}

/**
 * Whether a horizontal touch drag starting at `startFromLeftEdge` in a main pane
 * of `mainWidth` may open the right panel (leftward drag from the right half).
 */
export function canStartRightPanelOpenSwipe(input: {
  readonly dx: number;
  readonly startFromLeftEdge: number;
  readonly mainWidth: number;
  readonly edgeDeadZonePx?: number;
}): boolean {
  if (input.dx >= 0 || input.mainWidth <= 0) return false;
  const deadZone = input.edgeDeadZonePx ?? 0;
  const rightHalfStart = input.mainWidth * 0.45;
  return (
    input.startFromLeftEdge >= rightHalfStart &&
    input.startFromLeftEdge <= input.mainWidth - deadZone
  );
}

/**
 * Computes whether a completed horizontal swipe commits (opens or closes) based on
 * signed displacement along the gesture's commit direction (`direction`: +1 for right, -1 for left)
 * and rolling velocity samples.
 */
export function shouldCommitHorizontalSwipe(input: {
  readonly dx: number;
  readonly dy: number;
  readonly direction: 1 | -1;
  readonly samples: readonly VelocitySample[];
  readonly endX: number;
  readonly endTime: number;
}): boolean {
  if (Math.abs(input.dx) < SWIPE_HORIZONTAL_DOMINANCE * Math.abs(input.dy)) {
    return false;
  }
  const signedDistance = input.direction * input.dx;
  if (signedDistance >= SWIPE_TRIGGER_DISTANCE_PX) {
    return true;
  }
  if (signedDistance < SWIPE_FLICK_MIN_DISTANCE_PX) {
    return false;
  }
  const oldest = input.samples[0];
  if (!oldest) return false;
  const latest = input.samples.at(-1)!;
  const refX = input.endTime - oldest.time > 0 ? input.endX : latest.x;
  const refTime = input.endTime - oldest.time > 0 ? input.endTime : latest.time;
  const elapsed = refTime - oldest.time;
  if (elapsed <= 0) return false;
  const velocity = (input.direction * (refX - oldest.x)) / elapsed;
  return velocity >= SWIPE_FLICK_MIN_VELOCITY_PX_PER_MS;
}

export function pushVelocitySample(samples: VelocitySample[], x: number, time: number): void {
  const last = samples.at(-1);
  // Deduplicate identical-timestamp samples (e.g. pointermove + touchmove on the same frame).
  if (last && last.x === x && last.time === time) return;
  samples.push({ x, time });
  const cutoff = time - SWIPE_VELOCITY_WINDOW_MS;
  while (samples.length > 2 && samples[0]!.time < cutoff) {
    samples.shift();
  }
}

function isStandaloneDisplayMode(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { readonly standalone?: boolean };
  return (
    nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true
  );
}

export function browserBackEdgeDeadZonePx(): number {
  return isStandaloneDisplayMode() ? 0 : SWIPE_BROWSER_EDGE_DEAD_ZONE_PX;
}

const SHARED_BLOCKED_SWIPE_SELECTOR = [
  '[role="menu"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[data-slot="slider"]',
  '[data-slot="popover-popup"]',
  '[data-slot="popover-backdrop"]',
  '[data-slot="menu-backdrop"]',
  '[data-slot="select-backdrop"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="combobox-backdrop"]',
  '[data-context-menu="true"]',
  "[data-preview-panel-mode]",
  "[data-preview-viewport]",
  "[data-server-browser-surface]",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  "canvas",
].join(", ");

const CLOSED_SURFACE_BLOCKED_SELECTOR = [
  SHARED_BLOCKED_SWIPE_SELECTOR,
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-slot="dialog-backdrop"]',
  '[data-slot="sheet-backdrop"]',
  '[data-slot="sheet-viewport"]',
  "[data-app-sidebar]",
  "[data-chat-composer-overlay]",
  "[data-chat-composer-form]",
  "[data-thread-terminal-drawer]",
].join(", ");

const NESTED_OPEN_SHEET_BLOCKED_SELECTOR = [
  SHARED_BLOCKED_SWIPE_SELECTOR,
  '[role="alertdialog"]',
  '[data-slot="dialog-backdrop"]',
].join(", ");

/**
 * Returns true if any element in `path` can horizontally scroll (including shadow DOM
 * hosts via `composedPath()`).
 */
function pathHasHorizontalScroller(path: readonly EventTarget[]): boolean {
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const { overflowX } = getComputedStyle(node);
    if (overflowX === "auto" || overflowX === "scroll") {
      return true;
    }
  }
  return false;
}

export function isBlockedOpenSwipePath(path: readonly EventTarget[]): boolean {
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true;
    if (node.matches(CLOSED_SURFACE_BLOCKED_SELECTOR)) return true;
  }
  return pathHasHorizontalScroller(path);
}

/**
 * Checks whether a touch inside an already-open sheet (`sheetRoot`) hit a nested
 * interactive surface, dialog, text field, or horizontal scroller that owns the drag.
 */
export function isBlockedCloseSwipePath(
  path: readonly EventTarget[],
  sheetRoot: Element | null,
): boolean {
  const insideSheet: EventTarget[] = [];
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (sheetRoot !== null && node === sheetRoot) break;
    insideSheet.push(node);
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true;
    if (node.matches(NESTED_OPEN_SHEET_BLOCKED_SELECTOR)) return true;
    if (node.matches('[role="dialog"]') && node !== sheetRoot) return true;
  }
  return pathHasHorizontalScroller(insideSheet);
}

/**
 * Suppresses the single synthetic click emitted when a horizontal touch swipe releases,
 * dropping immediately on the next pointerdown so follow-up taps never lag.
 */
export function createSwipeClickGuard(): {
  readonly engage: () => void;
  readonly clear: () => void;
} {
  let cleanup: (() => void) | null = null;
  const clear = () => {
    cleanup?.();
    cleanup = null;
  };
  const engage = () => {
    clear();
    const stopClick = (event: Event) => {
      event.stopPropagation();
      event.preventDefault();
      clear();
    };
    const timer = setTimeout(clear, 300);
    window.addEventListener("click", stopClick, { capture: true });
    cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("click", stopClick, { capture: true });
    };
  };
  return { engage, clear };
}

export interface SheetSlideTarget {
  readonly popup: HTMLElement;
  readonly backdrop: HTMLElement | null;
  readonly width: number;
}

export function resolveSheetBackdrop(popup: HTMLElement): HTMLElement | null {
  const viewport = popup.closest('[data-slot="sheet-viewport"]');
  return (
    viewport?.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="sheet-backdrop"]') ??
    (viewport?.previousElementSibling instanceof HTMLElement
      ? viewport.previousElementSibling
      : null)
  );
}

export function clearSheetSlideStyles(target: SheetSlideTarget): void {
  target.popup.style.transition = "";
  target.popup.style.translate = "";
  target.popup.style.transform = "";
  target.popup.style.opacity = "";
  target.popup.style.visibility = "";
  if (target.backdrop) {
    target.backdrop.style.transition = "";
    target.backdrop.style.opacity = "";
  }
}

/**
 * Applies a live finger-tracking transform to a left- or right-anchored sheet.
 * `revealedFraction` is clamped to [0, 1] (0 = hidden off-screen, 1 = fully open).
 */
export function applySheetSlideProgress(
  target: SheetSlideTarget,
  side: "left" | "right",
  revealedPx: number,
): void {
  const revealed = Math.min(target.width, Math.max(0, revealedPx));
  const hiddenPx = target.width - revealed;
  const translateX = side === "left" ? -hiddenPx : hiddenPx;
  target.popup.style.transition = "none";
  target.popup.style.translate = "none";
  target.popup.style.visibility = "visible";
  target.popup.style.opacity = "1";
  target.popup.style.transform = `translate3d(${translateX}px, 0, 0)`;
  if (target.backdrop) {
    target.backdrop.style.transition = "none";
    target.backdrop.style.opacity = String(target.width > 0 ? revealed / target.width : 0);
  }
}

export function settleSheetSlideOpen(target: SheetSlideTarget | null): void {
  if (!target) return;
  target.popup.style.transition = "";
  target.popup.style.translate = "";
  target.popup.style.visibility = "";
  void target.popup.offsetWidth;
  target.popup.style.transform = "";
  target.popup.style.opacity = "";
  if (target.backdrop) {
    target.backdrop.style.transition = "";
    target.backdrop.style.opacity = "";
  }
}

/**
 * Slides a left- or right-anchored sheet cleanly off-screen, triggers `close()`,
 * and schedules style cleanup AFTER the transform transition finishes (never
 * synchronously inside an effect cleanup that would snap the sheet back mid-exit).
 */
export function settleSheetSlideClosed(input: {
  readonly target: SheetSlideTarget | null;
  readonly side: "left" | "right";
  readonly close: () => void;
  readonly onScheduleCleanup: (target: SheetSlideTarget) => void;
}): void {
  const { target, side, close, onScheduleCleanup } = input;
  if (!target) {
    close();
    return;
  }
  const offscreenX = side === "left" ? -target.width : target.width;
  target.popup.style.transition = "";
  target.popup.style.translate = "";
  void target.popup.offsetWidth;
  target.popup.style.transform = `translate3d(${offscreenX}px, 0, 0)`;
  target.popup.style.opacity = "0";
  if (target.backdrop) {
    target.backdrop.style.transition = "";
    target.backdrop.style.opacity = "0";
  }
  close();
  onScheduleCleanup(target);
}
