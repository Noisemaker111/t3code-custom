import { observeResize } from "./observeResize";

function nodeEdgeRect(node: Node, scroller: HTMLElement, atEnd: boolean): DOMRect | null {
  if (node instanceof Element) return node !== scroller ? node.getBoundingClientRect() : null;
  if (!(node instanceof Text) || node.data.length === 0) return null;
  const edge = document.createRange();
  edge.setStart(node, atEnd ? node.data.length : 0);
  edge.collapse(true);
  return edge.getBoundingClientRect();
}

/** Chromium returns an all-zero rect for collapsed carets on element nodes (blank lines, next to chips). */
function collapsedRangeRect(range: Range, scroller: HTMLElement): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.height > 0) return rect;
  const { startContainer: el, startOffset: i } = range;
  if (!(el instanceof Element)) return null;
  for (const [start, step] of [
    [i, 1],
    [i - 1, -1],
  ] as const) {
    for (let idx = start; idx >= 0 && idx < el.childNodes.length; idx += step) {
      const node = el.childNodes[idx];
      const box = node ? nodeEdgeRect(node, scroller, step < 0) : null;
      if (box && box.height > 0) return box;
    }
  }
  const box = el !== scroller ? el.getBoundingClientRect() : null;
  return box && box.height > 0 ? box : null;
}

/** Native anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph. */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
  onAdjust?: (deltaPx: number) => void,
): () => void {
  // Seeded by the observer's first report or an earlier scroll, never read here: that would force
  // a layout mid-commit. A resize before either is not corrected.
  let width: number | null = null;
  let anchor: { range: Range; top: number; container: Node; text: string } | null = null;
  let frame: number | null = null;
  let touchActive = false;
  let touchMomentumUntil = 0;

  const capture = () => {
    width ??= scroller.clientWidth;
    if (frame !== null || scroller.clientWidth !== width) return;
    if (touchActive || (touchMomentumUntil > 0 && performance.now() < touchMomentumUntil)) {
      anchor = null;
      return;
    }
    anchor = null;
    if (!enabled() || scroller.scrollTop === 0) return;
    const box = scroller.getBoundingClientRect();
    const selection =
      scroller.isContentEditable && document.activeElement === scroller
        ? document.getSelection()
        : null;
    if (selection?.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      const rect = collapsedRangeRect(range, scroller);
      if (
        rect &&
        scroller.contains(range.startContainer) &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom
      ) {
        const container = range.startContainer;
        anchor = { range, top: rect.top - box.top, container, text: container.textContent ?? "" };
        return;
      }
    }
    // A point near the top captures text rather than the paragraph's bounding box.
    const x = box.left + box.width / 2;
    // The first point can land in paragraph spacing. Look only within the first few lines.
    for (let inset = Math.min(24, box.height / 2); inset < Math.min(64, box.height); inset += 8) {
      const y = box.top + inset;
      const position = document.caretPositionFromPoint?.(x, y);
      const fallback = position ? null : document.caretRangeFromPoint?.(x, y);
      // Inside an <input> or <textarea> the caret node is the element and the offset indexes its value.
      const node = position?.offsetNode ?? fallback?.startContainer;
      if (!node || node.nodeType !== Node.TEXT_NODE || !scroller.contains(node)) continue;
      const range = document.createRange();
      range.setStart(node, position?.offset ?? fallback?.startOffset ?? 0);
      range.collapse(true);
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < scroller.clientHeight) {
        anchor = { range, top, container: node, text: node.textContent ?? "" };
        break;
      }
    }
  };
  const restore = () => {
    // Replacing an anchored node relocates a live Range onto its parent element. A recycled
    // row keeps its nodes but shows other text; a streaming one only appends.
    if (
      !enabled() ||
      !anchor ||
      anchor.range.startContainer !== anchor.container ||
      !anchor.container.textContent?.startsWith(anchor.text) ||
      !scroller.contains(anchor.container)
    )
      return;
    const rect = collapsedRangeRect(anchor.range, scroller);
    if (!rect) return;
    const delta = rect.top - scroller.getBoundingClientRect().top - anchor.top;
    // No size limit: narrowing a long chat moves the reader's line by thousands of pixels.
    if (Math.abs(delta) > 0.5) {
      onAdjust?.(delta);
      scroller.scrollTop += delta;
    }
  };
  const stop = observeResize(scroller, () => {
    const nextWidth = scroller.clientWidth;
    if (width === null) width = nextWidth;
    // Ignore sub-2px width jitter (fractional zoom / overlay scrollbar flicker).
    if (Math.abs(nextWidth - width) < 2) {
      width = nextWidth;
      capture();
      return;
    }
    width = nextWidth;
    restore();
    if (frame !== null) cancelAnimationFrame(frame);
    // Virtualized rows can finish measuring in the next frame. Keep the same text anchor then.
    frame = requestAnimationFrame(() => {
      restore();
      frame = null;
      capture();
    });
  });
  scroller.addEventListener("scroll", capture, { passive: true });
  scroller.addEventListener("input", capture);
  const captureSelection = () => {
    if (document.activeElement === scroller) capture();
  };
  if (scroller.isContentEditable) document.addEventListener("selectionchange", captureSelection);
  const interrupt = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    anchor = null;
    if (touchActive) {
      frame = null;
      return;
    }
    // Scrolling wins over a pending resize correction; the next frame captures the reader's new place.
    frame = requestAnimationFrame(() => {
      frame = null;
      width = scroller.clientWidth;
      capture();
    });
  };
  const onTouchStart = () => {
    touchActive = true;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    anchor = null;
  };
  const onTouchEnd = () => {
    touchActive = false;
    touchMomentumUntil = performance.now() + 800;
  };
  scroller.addEventListener("pointerdown", interrupt);
  scroller.addEventListener("keydown", interrupt);
  scroller.addEventListener("wheel", interrupt, { passive: true });
  scroller.addEventListener("touchstart", onTouchStart, { passive: true });
  scroller.addEventListener("touchmove", interrupt, { passive: true });
  scroller.addEventListener("touchend", onTouchEnd, { passive: true });
  scroller.addEventListener("touchcancel", onTouchEnd, { passive: true });
  return () => {
    stop();
    if (frame !== null) cancelAnimationFrame(frame);
    scroller.removeEventListener("scroll", capture);
    scroller.removeEventListener("input", capture);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("pointerdown", interrupt);
    scroller.removeEventListener("keydown", interrupt);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchstart", onTouchStart);
    scroller.removeEventListener("touchmove", interrupt);
    scroller.removeEventListener("touchend", onTouchEnd);
    scroller.removeEventListener("touchcancel", onTouchEnd);
  };
}
