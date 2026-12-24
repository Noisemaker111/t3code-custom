import { T, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ClipboardPasteIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ThreadUnresolvedAsk } from "./ThreadCompanionApi";

export function ThreadOpenAsksBar(props: {
  readonly asks: ReadonlyArray<ThreadUnresolvedAsk>;
  readonly busyAskId?: string | null;
  readonly onResolve: (askId: string) => void;
  readonly onDismiss: (askId: string) => void;
  readonly onPaste?: (ask: ThreadUnresolvedAsk) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const [hoveredAskId, setHoveredAskId] = useState<string | null>(null);

  if (props.asks.length === 0) return null;

  const sorted = [...props.asks].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const count = sorted.length;

  return (
    <div
      aria-label={count === 1 ? gt`1 open ask` : gt`${count} open asks`}
      className="mb-1.5 flex flex-col gap-0.5 pointer-coarse:max-h-[28dvh] pointer-coarse:overflow-y-auto pointer-coarse:overscroll-contain"
      onMouseLeave={() => setHoveredAskId(null)}
    >
      {sorted.map((ask, index) => {
        const busy = props.busyAskId === ask.askId;
        // Older asks sit higher in the pile and overlap the strip above them. Touch screens cannot
        // hover, so there every strip lies flat and unfolded, its remove button shown.
        const lift = Math.min(10, (count - 1 - index) * 2) + (hoveredAskId === ask.askId ? 4 : 0);
        const age = formatRelativeTimeLabel(ask.createdAt, nowMs, m);
        return (
          <div
            key={ask.askId}
            data-open-ask={ask.askId}
            className="group relative rounded-sm bg-muted/70 px-2.5 py-1.25 transition-transform duration-200 focus-within:z-30 hover:z-30 pointer-coarse:transform-none!"
            style={{ transform: `translateY(-${lift}px)`, zIndex: count - index }}
            onMouseEnter={() => setHoveredAskId(ask.askId)}
          >
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 truncate text-xs leading-tight font-medium text-foreground/90">
                {ask.sourceQuote}
              </p>
              <span className="relative flex shrink-0 items-center text-right">
                <span className="text-2xs text-muted-foreground tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:hidden">
                  {age}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => props.onDismiss(ask.askId)}
                  aria-label={gt`Remove ask`}
                  className="absolute -top-[13px] right-[-5px] p-0.5 text-destructive opacity-0 transition-all group-hover:opacity-100 group-focus-within:opacity-100 hover:scale-125 focus-visible:opacity-100 disabled:pointer-events-none pointer-coarse:static pointer-coarse:inline-flex pointer-coarse:size-10 pointer-coarse:items-center pointer-coarse:justify-center pointer-coarse:rounded pointer-coarse:opacity-100"
                >
                  <XIcon className="size-3.5 pointer-coarse:size-4" />
                </button>
              </span>
            </div>
            <div className="grid transition-[grid-template-rows] duration-200 [grid-template-rows:0fr] group-focus-within:[grid-template-rows:1fr] group-hover:[grid-template-rows:1fr] pointer-coarse:[grid-template-rows:1fr]">
              <div className="min-h-0 overflow-hidden">
                {ask.fullSourceText === ask.sourceQuote ? null : (
                  <p className="mt-1 line-clamp-2 text-2xs leading-snug text-muted-foreground">
                    {ask.fullSourceText}
                  </p>
                )}
                <div className="mt-1.5 flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={busy || props.onPaste === undefined}
                    onClick={() => props.onPaste?.(ask)}
                  >
                    <ClipboardPasteIcon className="size-3" />
                    <span>
                      <T>Paste</T>
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => props.onResolve(ask.askId)}
                  >
                    {busy ? <Spinner size="xs" /> : <ArrowUpIcon className="size-3" />}
                    <span>
                      <T>Send</T>
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
