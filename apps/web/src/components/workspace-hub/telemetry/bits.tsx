// Small pieces of the page: a figure, a titled panel, a state dot, label cleanups.
import { useState, type ReactNode } from "react";

import { observeResize } from "../../../lib/observeResize";
import { cn } from "../../../lib/utils";
import type { Row, Tone } from "./model";

const regions = new Intl.DisplayNames(["en"], { type: "region" });

/** Cloudflare's two-letter codes, spelled out; anything else passes through. */
export function countryName(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return code || "unknown";
  return regions.of(code) ?? code;
}

export const statusLabel = (code: string) => (code ? `HTTP ${code}` : "no status");
export const titleCase = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : "unknown");

export const TONE_TEXT: Record<Tone, string> = {
  err: "text-destructive",
  warn: "text-(--warn-text)",
  ok: "text-foreground",
  none: "text-muted-foreground",
};

/** Color only for what is wrong: a healthy or silent project gets a plain dot. */
export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        tone === "err"
          ? "bg-destructive"
          : tone === "warn"
            ? "bg-warning"
            : tone === "ok"
              ? "bg-foreground/30"
              : "border border-foreground/30",
        className,
      )}
    />
  );
}

export const stateWord = (row: Row) =>
  row.tone === "err"
    ? "Down"
    : row.tone === "warn"
      ? row.problems.every((p) => p.includes("trunk checks"))
        ? "Checks failing"
        : "Errors"
      : row.report.uptime
        ? "Up"
        : row.main
          ? "Running"
          : "Quiet";

export function Figure({
  label,
  value,
  sub,
  tone = "ok",
  signal,
  big = false,
}: {
  label: string;
  value: string;
  sub?: ReactNode;
  tone?: Tone;
  signal?: string | undefined;
  big?: boolean;
}) {
  return (
    <div data-signal={signal} data-filled={value === "–" ? "false" : "true"} className="min-w-0">
      <div className="truncate text-3xs text-muted-foreground">{label}</div>
      <div
        className={cn(
          "truncate font-semibold tracking-tight",
          big ? "text-2xl leading-7" : "text-base leading-5",
          TONE_TEXT[tone],
        )}
      >
        {value}
      </div>
      {sub ? (
        <div className="line-clamp-2 text-3xs [overflow-wrap:anywhere] text-muted-foreground">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

export function Panel({
  title,
  right,
  className,
  children,
}: {
  title: string;
  right?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        "flex min-w-0 flex-col gap-1 bg-background px-3 py-2",
        // In one column, panels below the fold are not laid out until they are near.
        "@max-3xl:[contain-intrinsic-size:auto_14rem] @max-3xl:[content-visibility:auto]",
        className,
      )}
    >
      <header className="flex min-h-4 items-baseline justify-between gap-2">
        <h3 className="truncate text-xs font-semibold text-foreground">{title}</h3>
        {right ? (
          <div className="min-w-0 truncate text-3xs text-muted-foreground">{right}</div>
        ) : null}
      </header>
      {children}
    </section>
  );
}

/** One line per project that has something wrong, all of its problems on it. */
export function Problems({
  rows,
  onSelect,
}: {
  rows: ReadonlyArray<Row>;
  onSelect?: (name: string) => void;
}) {
  const bad = rows.filter((r) => r.problems.length);
  if (bad.length === 0) return null;
  return (
    <ul
      className={cn("grid gap-x-4 text-2xs", bad.length > 1 && "@3xl:grid-cols-2 @7xl:grid-cols-3")}
    >
      {bad.map((row) => (
        <li key={row.name} className="min-w-0">
          <button
            type="button"
            onClick={() => onSelect?.(row.name)}
            className="flex w-full min-w-0 cursor-pointer items-baseline gap-1.5 text-left hover:bg-muted"
          >
            <Dot tone={row.tone} />
            <span className="shrink-0 font-semibold text-foreground">{row.name}</span>
            <span className={cn("min-w-0", TONE_TEXT[row.tone], bad.length > 1 && "truncate")}>
              {row.problems.join(" · ")}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The first `cap` of a long list, the rest on request: a board at ten times today must not build thousands of rows nobody asked for. */
export function Capped<T>({
  items,
  cap,
  children,
}: {
  items: ReadonlyArray<T>;
  cap: number;
  children: (item: T) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  return (
    <>
      {(all ? items : items.slice(0, cap)).map(children)}
      {items.length > cap ? (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="col-span-full cursor-pointer px-1 py-1 text-left text-3xs text-muted-foreground underline"
        >
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      ) : null}
    </>
  );
}

/** The least height that packs these, in order, into that many columns. */
function packedHeight(heights: ReadonlyArray<number>, columns: number): number {
  const needs = (limit: number) => {
    let columns = 1;
    let used = 0;
    for (const h of heights) {
      if (used + h > limit) [columns, used] = [columns + 1, h];
      else used += h;
    }
    return columns;
  };
  let low = Math.max(0, ...heights);
  let high = heights.reduce((a, b) => a + b, 0);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (needs(middle) > columns) low = middle + 1;
    else high = middle;
  }
  return low;
}

function packBoard(board: HTMLDivElement | null) {
  if (!board) return;
  const panels = () => [...board.children] as HTMLElement[];
  const fit = () => {
    const width = panels()[0]?.offsetWidth;
    const columns = width ? Math.round(board.clientWidth / width) : 1;
    board.style.height =
      columns > 1
        ? `${packedHeight(
            panels().map((p) => p.offsetHeight),
            columns,
          )}px`
        : "";
  };
  let stop = () => {};
  const watch = () => {
    stop();
    stop = observeResize(panels(), fit);
    fit();
  };
  const added = new MutationObserver(watch);
  added.observe(board, { childList: true });
  watch();
  return () => {
    stop();
    added.disconnect();
  };
}

/**
 * Panels packed down one, two or three columns. Not CSS columns: those lay the whole board out again
 * every time one chart draws, which stalls scrolling. A wrapping flex column packs the same way once
 * it is told how tall to be.
 */
export function Board({ children }: { children: ReactNode }) {
  return (
    <div
      ref={packBoard}
      className="flex flex-col flex-wrap content-start *:w-full *:shrink-0 *:border-b *:border-border @3xl:*:w-1/2 @3xl:*:border-r @6xl:*:w-1/3"
    >
      {children}
    </div>
  );
}
