/**
 * Shared mobile visual-viewport and soft-keyboard state calculation.
 * Covers both iOS Safari overlay keyboards and Android `resizes-content`.
 */

const MOBILE_KEYBOARD_HEIGHT_THRESHOLD_PX = 150;
const MOBILE_PINCH_ZOOM_THRESHOLD = 1.01;

export interface MobileViewportSample {
  readonly innerHeight: number;
  readonly visualHeight: number;
  readonly visualWidth: number;
  readonly visualOffsetTop: number;
  readonly visualScale: number;
  readonly editableFocused: boolean;
  readonly virtualKeyboardHeight: number;
}

export interface MobileViewportBaseline {
  readonly width: number;
  readonly fullHeight: number;
}

export interface MobileViewportLayoutState {
  readonly resized: boolean;
  readonly keyboardOpen: boolean;
  readonly heightPx: number;
  readonly offsetTopPx: number;
  readonly collapseTopSafeArea: boolean;
  readonly collapseBottomSafeArea: boolean;
  readonly baseline: MobileViewportBaseline;
}

export function isEditableElement(element: Element | null): boolean {
  if (!element || typeof HTMLElement === "undefined" || !(element instanceof HTMLElement)) {
    return false;
  }
  if (
    (typeof HTMLInputElement !== "undefined" && element instanceof HTMLInputElement) ||
    (typeof HTMLTextAreaElement !== "undefined" && element instanceof HTMLTextAreaElement)
  ) {
    return !element.readOnly && !element.disabled;
  }
  return element.isContentEditable;
}

export function computeMobileViewportState(
  sample: MobileViewportSample,
  previousBaseline: MobileViewportBaseline | null,
): MobileViewportLayoutState {
  const visualHeight = Math.max(0, Math.round(sample.visualHeight));
  const visualWidth = Math.max(0, Math.round(sample.visualWidth));
  const offsetTopPx = Math.max(0, Math.round(sample.visualOffsetTop));
  const innerHeight = Math.max(0, Math.round(sample.innerHeight));

  // Track the tallest layout/visual height seen at this orientation width so Android
  // `resizes-content` (where innerHeight shrinks with visualViewport.height) still
  // detects when the soft keyboard is open.
  const sameWidth =
    previousBaseline !== null && Math.abs(previousBaseline.width - visualWidth) <= 2;
  const observedFull = Math.max(innerHeight, visualHeight);
  const fullHeight = sameWidth ? Math.max(previousBaseline.fullHeight, observedFull) : observedFull;
  const baseline: MobileViewportBaseline = { width: visualWidth, fullHeight };

  if (sample.visualScale > MOBILE_PINCH_ZOOM_THRESHOLD) {
    return {
      resized: false,
      keyboardOpen: false,
      heightPx: visualHeight,
      offsetTopPx: 0,
      collapseTopSafeArea: false,
      collapseBottomSafeArea: false,
      baseline,
    };
  }

  // iOS Safari overlay keyboard: visualViewport shrinks while innerHeight stays tall.
  const overlayGap = innerHeight - visualHeight;
  const keyboardOverlay = overlayGap > MOBILE_KEYBOARD_HEIGHT_THRESHOLD_PX;

  // Android Chrome `resizes-content`: both innerHeight and visualViewport shrink relative
  // to the orientation's full baseline while an editable control holds focus.
  const resizedContentGap = fullHeight - visualHeight;
  const keyboardResizedContent =
    sample.editableFocused && resizedContentGap > MOBILE_KEYBOARD_HEIGHT_THRESHOLD_PX;

  const virtualKeyboardOpen = sample.virtualKeyboardHeight > 0;
  const keyboardOpen = virtualKeyboardOpen || keyboardOverlay || keyboardResizedContent;

  // Only pin `#root` to the visualViewport band when the layout viewport did not already
  // shrink (iOS Safari overlay keyboard or iOS Safari viewport scroll offset with focus).
  const resized = keyboardOverlay || (offsetTopPx > 1 && sample.editableFocused);

  return {
    resized,
    keyboardOpen,
    heightPx: visualHeight,
    offsetTopPx: resized ? offsetTopPx : 0,
    collapseTopSafeArea: resized && offsetTopPx > 0,
    collapseBottomSafeArea: keyboardOpen,
    baseline,
  };
}

export interface VisibleViewportRect {
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
  readonly width: number;
}

/**
 * Returns the live visible viewport bounds in layout-viewport client coordinates.
 * Falls back to `view.innerHeight`/`view.innerWidth` when `visualViewport` is absent
 * or while pinch-zoomed.
 */
export function readVisibleViewportRect(view: Window): VisibleViewportRect {
  const vv = view.visualViewport;
  if (!vv || vv.scale > MOBILE_PINCH_ZOOM_THRESHOLD) {
    return {
      top: 0,
      bottom: view.innerHeight,
      height: view.innerHeight,
      width: view.innerWidth,
    };
  }
  const top = Math.max(0, vv.offsetTop);
  const height = Math.max(0, vv.height);
  return {
    top,
    bottom: top + height,
    height,
    width: vv.width,
  };
}
