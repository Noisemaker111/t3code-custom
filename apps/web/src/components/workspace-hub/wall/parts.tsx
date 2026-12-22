// Dense pieces the wall pages share: a table that shows the first rows and the rest on request, a
// thin meter, a grid of named facts, and the lines naming what is wrong.
import { useState, type ReactElement, type ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { Dot, TONE_TEXT } from "../telemetry/bits";
import type { Tone } from "../telemetry/model";

export function Tip({
  text,
  children,
}: {
  text: string | null | undefined;
  children: ReactElement;
}) {
  if (!text) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
}

export interface Column<T, C = undefined> {
  head: string;
  cell: (row: T, context: C) => ReactNode;
  /** Numbers sit right and keep to their own width. */
  num?: boolean;
  /** A Tailwind width for the column, such as `w-1/3`. */
  width?: string;
  tone?: (row: T, context: C) => Tone;
}

export function DataTable<T, C = undefined>({
  signal,
  columns,
  rows,
  rowKey,
  cap = 10,
  onRow,
  empty = "Nothing recorded.",
  context,
}: {
  signal?: string;
  columns: ReadonlyArray<Column<T, C>>;
  rows: ReadonlyArray<T>;
  rowKey: (row: T, index: number) => string;
  cap?: number;
  onRow?: ((row: T) => void) | undefined;
  empty?: string;
  context?: C;
}) {
  const [all, setAll] = useState(false);
  if (!rows.length) return <p className="text-2xs text-muted-foreground">{empty}</p>;
  return (
    <div data-signal={signal} data-filled="true" className="min-w-0 overflow-x-auto">
      <table className="w-full text-3xs">
        <thead className="text-muted-foreground">
          <tr>
            {columns.map((c) => (
              <th
                key={c.head}
                className={cn(
                  "pr-2 font-medium last:pr-0",
                  c.num ? "text-right whitespace-nowrap" : "text-left",
                  c.width,
                )}
              >
                {c.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(all ? rows : rows.slice(0, cap)).map((row, i) => (
            <tr
              key={rowKey(row, i)}
              onClick={onRow ? () => onRow(row) : undefined}
              className={cn(
                "border-t border-border align-top",
                onRow && "cursor-pointer hover:bg-muted",
              )}
            >
              {columns.map((c) => (
                <td
                  key={c.head}
                  className={cn(
                    "py-0.5 pr-2 leading-tight last:pr-0",
                    c.num ? "text-right whitespace-nowrap" : "[overflow-wrap:anywhere]",
                    c.tone && TONE_TEXT[c.tone(row, context as C)],
                  )}
                >
                  {c.cell(row, context as C)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > cap ? (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="cursor-pointer py-1 text-3xs text-muted-foreground underline"
        >
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      ) : null}
    </div>
  );
}

/** Two lines of a long command or message; the rest is in its title. */
export function Clamp({ text, mono = false }: { text: string; mono?: boolean }) {
  return (
    <Tip text={text}>
      <span className={cn("line-clamp-2 break-all", mono && "font-mono")}>{text}</span>
    </Tip>
  );
}

export function Meter({
  ratio,
  tone = "ok",
  className,
}: {
  ratio: number | null | undefined;
  tone?: Tone;
  className?: string;
}) {
  const known = ratio !== null && ratio !== undefined && Number.isFinite(ratio);
  return (
    <span
      aria-hidden
      className={cn("block h-1.5 min-w-0 overflow-hidden rounded-xs bg-(--viz-fill)", className)}
    >
      {known ? (
        <span
          className={cn(
            "block h-full",
            tone === "err" ? "bg-destructive" : tone === "warn" ? "bg-warning" : "bg-(--viz-1)",
          )}
          style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%` }}
        />
      ) : null}
    </span>
  );
}

export function Facts({
  signal,
  items,
  className,
}: {
  signal?: string;
  items: ReadonlyArray<readonly [label: string, value: ReactNode, tone?: Tone]>;
  className?: string;
}) {
  return (
    <dl
      data-signal={signal}
      data-filled={items.length ? "true" : "false"}
      className={cn("grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-3xs", className)}
    >
      {items.map(([label, value, tone]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className={cn("min-w-0 [overflow-wrap:anywhere]", tone && TONE_TEXT[tone])}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface Flag {
  tone: Tone;
  who: string;
  text: string;
  onSelect?: () => void;
}

/** One line per thing that is wrong, so it is seen before anything is read. */
export function Flags({ flags }: { flags: ReadonlyArray<Flag> }) {
  const [all, setAll] = useState(false);
  if (!flags.length) return null;
  return (
    <ul
      data-signal="problems"
      data-filled="true"
      className="grid gap-x-4 px-3 pt-0.5 text-2xs @3xl:grid-cols-2 @7xl:grid-cols-3"
    >
      {(all ? flags : flags.slice(0, 9)).map((f) => (
        <li key={`${f.who}${f.text}`} className="min-w-0">
          <button
            type="button"
            onClick={f.onSelect}
            disabled={!f.onSelect}
            className="flex w-full min-w-0 items-baseline gap-1.5 text-left enabled:cursor-pointer enabled:hover:bg-muted"
          >
            <Dot tone={f.tone} />
            <span className="shrink-0 font-semibold text-foreground">{f.who}</span>
            <Tip text={f.text}>
              <span className={cn("min-w-0 truncate", TONE_TEXT[f.tone])}>{f.text}</span>
            </Tip>
          </button>
        </li>
      ))}
      {flags.length > 9 ? (
        <li>
          <button
            type="button"
            onClick={() => setAll((v) => !v)}
            className="cursor-pointer text-3xs text-muted-foreground underline"
          >
            {all ? "Show fewer" : `Show all ${flags.length}`}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

export function GroupHead({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-t border-border px-3 pt-2 pb-1 text-3xs text-muted-foreground">
      <span className="font-semibold">{children}</span>
      {right}
    </div>
  );
}

/** A small button in a panel: stop, copy, save. */
export function TextButton({
  onClick,
  disabled,
  active,
  danger,
  title,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <Tip text={title}>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={active}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className={cn(
          "cursor-pointer rounded-sm border border-border px-1.5 text-3xs whitespace-nowrap hover:bg-muted disabled:cursor-default disabled:opacity-50",
          active && "bg-accent font-semibold",
          danger && "text-destructive",
        )}
      >
        {children}
      </button>
    </Tip>
  );
}
