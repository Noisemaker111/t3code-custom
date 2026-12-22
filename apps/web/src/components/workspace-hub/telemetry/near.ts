// Charts are drawn only while their box is on screen or just off it, and only when their numbers
// change: a week of hours redrawn for every chart on the page is what makes a board stutter.
import { useState } from "react";

const watchers = new WeakMap<Element, (near: boolean) => void>();
let observer: IntersectionObserver | undefined;

function watch(box: Element, setNear: (near: boolean) => void): (() => void) | void {
  if (typeof IntersectionObserver === "undefined") return setNear(true);
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting);
    },
    // scrollMargin reaches past the pane's own scroller, which rootMargin does not.
    { rootMargin: "300px", scrollMargin: "300px" } as IntersectionObserverInit,
  );
  watchers.set(box, setNear);
  observer.observe(box);
  return () => {
    watchers.delete(box);
    observer?.unobserve(box);
  };
}

/** Ref for a chart's box. The box keeps its size; only what is inside it comes and goes. */
export function useNearScreen(): [(box: Element | null) => (() => void) | void, boolean] {
  const [near, setNear] = useState(false);
  const [ref] = useState(() => (box: Element | null) => (box ? watch(box, setNear) : undefined));
  return [ref, near];
}

/** Equal by value through arrays and plain objects; functions by identity. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) =>
    sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}
