import {
  computeMobileViewportState,
  isEditableElement,
  type MobileViewportBaseline,
} from "./mobileViewport";

type VirtualKeyboard = EventTarget & {
  readonly boundingRect: Pick<DOMRectReadOnly, "height">;
  readonly overlaysContent: boolean;
};

type KeyboardWindow = Pick<Window, "innerHeight" | "visualViewport"> & {
  readonly document?: Pick<Document, "activeElement" | "addEventListener" | "removeEventListener">;
  readonly navigator: Navigator & { readonly virtualKeyboard?: VirtualKeyboard };
};

export function createSoftwareKeyboardStore(win: KeyboardWindow | undefined, isDesktop: boolean) {
  const listeners = new Set<() => void>();
  let keyboardOpen = false;
  let baseline: MobileViewportBaseline | null = null;
  const viewport = isDesktop ? undefined : win?.visualViewport;
  const keyboard = isDesktop ? undefined : win?.navigator.virtualKeyboard;
  const doc = isDesktop ? undefined : win?.document;

  const computeCurrent = () => {
    const virtualKeyboardHeight =
      keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)
        ? keyboard.boundingRect.height
        : 0;
    if (!viewport || !win) {
      return virtualKeyboardHeight > 0;
    }
    const next = computeMobileViewportState(
      {
        innerHeight: win.innerHeight,
        visualHeight: viewport.height,
        visualWidth: viewport.width,
        visualOffsetTop: viewport.offsetTop,
        visualScale: viewport.scale,
        editableFocused: isEditableElement(doc?.activeElement ?? null),
        virtualKeyboardHeight,
      },
      baseline,
    );
    baseline = next.baseline;
    return next.keyboardOpen;
  };

  const getSnapshot = () => {
    if (keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)) {
      return keyboard.boundingRect.height > 0;
    }
    return keyboardOpen;
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const sync = () => {
    const nextOpen = computeCurrent();
    if (nextOpen !== keyboardOpen) {
      keyboardOpen = nextOpen;
      notify();
    }
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      baseline = null;
      keyboardOpen = computeCurrent();
      viewport?.addEventListener("resize", sync);
      viewport?.addEventListener("scroll", sync);
      doc?.addEventListener("focusin", sync, true);
      doc?.addEventListener("focusout", sync, true);
      keyboard?.addEventListener("geometrychange", sync);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", sync);
        viewport?.removeEventListener("scroll", sync);
        doc?.removeEventListener("focusin", sync, true);
        doc?.removeEventListener("focusout", sync, true);
        keyboard?.removeEventListener("geometrychange", sync);
      }
    };
  };

  return { getSnapshot, subscribe };
}
