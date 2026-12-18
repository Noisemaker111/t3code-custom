import { useLayoutEffect, useRef, type UIEvent } from "react";

export function useOutputScroll(enabled: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastPin = useRef<number | null>(null);
  const following = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pin new output only if the reader is still at the previous end
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) {
      lastPin.current = null;
      following.current = true;
      return;
    }
    if (!enabled || !following.current) return;
    const end = node.scrollHeight - node.clientHeight;
    // A stream commit can beat the browser's scroll event.
    if (lastPin.current !== null && node.scrollTop < Math.min(lastPin.current, end) - 1) {
      following.current = false;
      return;
    }
    node.scrollTop = end;
    lastPin.current = node.scrollTop;
  });

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
    if (following.current) lastPin.current = node.scrollTop;
  };
  return { scrollRef, onScroll };
}
