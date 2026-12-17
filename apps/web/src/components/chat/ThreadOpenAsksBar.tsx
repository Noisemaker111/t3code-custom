import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ListChecksIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import type { ThreadUnresolvedAsk } from "./ThreadCompanionApi";

export function ThreadOpenAsksBar(props: {
  readonly asks: ReadonlyArray<ThreadUnresolvedAsk>;
  readonly busyAskId?: string | null;
  readonly onResolve: (askId: string) => void;
  readonly onDismiss: (askId: string) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  if (props.asks.length === 0) return null;

  const count = props.asks.length;

  return (
    <div className="mb-2 rounded-xl border border-border/80 bg-card/85 text-sm shadow-xs backdrop-blur-xs">
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex min-w-0 items-center gap-2">
          <ListChecksIcon className="size-4 shrink-0 text-warning" />
          <span className="font-medium text-foreground">
            {count === 1 ? gt`1 open ask` : gt`${count} open asks`}
          </span>
          {!expanded ? (
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {props.asks[0]?.sourceQuote}
            </span>
          ) : null}
        </span>
        {expanded ? (
          <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
      </button>

      {expanded ? (
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {props.asks.map((ask) => {
            const busy = props.busyAskId === ask.askId;
            return (
              <li
                key={ask.askId}
                className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 sm:flex-nowrap"
              >
                <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground/90">
                  {ask.sourceQuote}
                </p>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => props.onResolve(ask.askId)}
                  >
                    <CheckIcon className="size-3.5 text-success" />
                    <span>
                      <T>Done</T>
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => props.onDismiss(ask.askId)}
                    aria-label={gt`Drop ask`}
                  >
                    <XIcon className="size-3.5 text-muted-foreground" />
                    <span>
                      <T>Drop</T>
                    </span>
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
