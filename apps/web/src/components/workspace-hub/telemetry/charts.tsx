// Small SVG charts. Geometry stretches with its box; every word is HTML, so nothing distorts.
// Each chart can carry `signal`, the name of the collected data it draws (see signals.mjs).
import { memo, useState, type PointerEvent, type ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { count as fmtCount } from "./format";
import { sameValue, useNearScreen } from "./near";

export const INK = {
  one: "var(--viz-1)",
  two: "var(--viz-2)",
  three: "var(--viz-3)",
  err: "var(--destructive)",
  warn: "var(--warning)",
  ok: "var(--success)",
  quiet: "color-mix(in srgb, var(--foreground) 34%, transparent)",
} as const;

export interface Series {
  label: string;
  color: string;
  values: ReadonlyArray<number | null>;
}

export interface Mark {
  at: number;
  kind: "deploy" | "outage";
  label: string;
}

const finite = (v: number | null | undefined): v is number => v !== null && v !== undefined;

/** Maps a value to 0..1 of the plot's height. */
type Scale = (v: number) => number;

function linePath(values: ReadonlyArray<number | null>, scale: Scale): string {
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (!finite(v)) {
      pen = false;
      return;
    }
    const x = i * 10 + 5;
    const y = 98 - scale(v) * 94;
    // A lone point still has to be visible: a zero-length segment draws its round cap.
    d += pen ? `L${x} ${y}` : `M${x} ${y}h0.01`;
    pen = true;
  });
  return d;
}

function barPath(values: ReadonlyArray<number>, base: ReadonlyArray<number>, max: number): string {
  let d = "";
  values.forEach((v, i) => {
    if (!v) return;
    const bottom = 100 - ((base[i] ?? 0) / max) * 96;
    const height = Math.max(1.5, (v / max) * 96);
    d += `M${i * 10 + 1} ${bottom}v${-height}h8v${height}z`;
  });
  return d;
}

const niceMax = (value: number) => {
  if (value <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 2.5, 5, 10].map((m) => m * step).find((m) => m >= value) ?? value;
};

export const TimeChart = memo(function TimeChart({
  times,
  lines = [],
  bars = [],
  marks = [],
  format = fmtCount,
  timeLabel,
  className,
  signal,
  log = false,
  empty = "Nothing recorded in this range.",
}: {
  /** Latency spans decades: a log axis keeps the typical line readable beside the tail. */
  log?: boolean;
  times: ReadonlyArray<number>;
  lines?: ReadonlyArray<Series>;
  /** Stacked bottom to top. */
  bars?: ReadonlyArray<Series>;
  marks?: ReadonlyArray<Mark>;
  format?: (v: number) => string;
  timeLabel: (at: number) => string;
  className?: string | undefined;
  signal?: string | undefined;
  empty?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [box, near] = useNearScreen();
  const n = times.length;
  const stacks = bars.map((b) => b.values.map((v) => v ?? 0));
  const bases = stacks.map((_, k) =>
    Array.from({ length: n }, (_, i) => stacks.slice(0, k).reduce((t, s) => t + (s[i] ?? 0), 0)),
  );
  const totals = Array.from({ length: n }, (_, i) => stacks.reduce((t, s) => t + (s[i] ?? 0), 0));
  const peak = Math.max(0, ...totals, ...lines.flatMap((l) => l.values.filter(finite)));
  const positive = lines.flatMap((l) => l.values.filter(finite)).filter((v) => v > 0);
  const floor = log && positive.length ? 10 ** Math.floor(Math.log10(Math.min(...positive))) : 0;
  const max = floor ? 10 ** Math.ceil(Math.log10(Math.max(peak, floor * 10))) : niceMax(peak);
  const scale: Scale = floor
    ? (v) => Math.max(0, Math.log10(Math.max(v, floor) / floor) / Math.log10(max / floor))
    : (v) => v / max;
  const decades = floor
    ? Array.from(
        { length: Math.round(Math.log10(max / floor)) - 1 },
        (_, i) => floor * 10 ** (i + 1),
      )
    : [];
  const step = n > 1 ? times[1]! - times[0]! : 1;
  const at = (t: number) => ((t - times[0]!) / (step * n)) * 100;
  const has = peak > 0 || lines.some((l) => l.values.some(finite));

  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const i = Math.floor(((event.clientX - box.left) / box.width) * n);
    setHover(i >= 0 && i < n ? i : null);
  };

  return (
    <div
      ref={box}
      data-signal={signal}
      data-filled={has ? "true" : "false"}
      className={cn("flex min-h-24 min-w-0 flex-col", className)}
    >
      <div
        className="relative min-h-0 flex-1 touch-pan-y"
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {near ? (
          <svg
            viewBox={`0 0 ${Math.max(1, n) * 10} 100`}
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
            role="img"
            aria-label={[...bars, ...lines].map((s) => s.label).join(", ")}
          >
            {(floor ? [max, ...decades].map((v) => 98 - scale(v) * 94) : [4, 36, 68]).map((y) => (
              <path
                key={y}
                d={`M0 ${y}H${n * 10}`}
                stroke="var(--viz-grid)"
                strokeDasharray="2 4"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            <path
              d={`M0 100H${n * 10}`}
              stroke="var(--viz-grid)"
              vectorEffect="non-scaling-stroke"
            />
            {bars.map((b, k) => (
              <path key={b.label} d={barPath(stacks[k]!, bases[k]!, max)} fill={b.color} />
            ))}
            {lines.map((l) => (
              <path
                key={l.label}
                d={linePath(l.values, scale)}
                fill="none"
                stroke={l.color}
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {marks
              .filter((m) => at(m.at) >= 0 && at(m.at) <= 100)
              .map((m) => (
                <path
                  key={`${m.kind}${m.at}${m.label}`}
                  // A deploy is a tick on the top edge; an outage crosses the whole plot.
                  d={`M${(at(m.at) / 100) * n * 10} 0V${m.kind === "outage" ? 100 : 9}`}
                  stroke={m.kind === "outage" ? INK.err : INK.quiet}
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            {hover !== null ? (
              <path
                d={`M${hover * 10 + 5} 0V100`}
                stroke="var(--foreground)"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
        ) : null}
        {has ? (
          <>
            {[max, ...decades].map((v) => (
              <span
                key={v}
                className="pointer-events-none absolute right-0 -translate-y-1/2 bg-background pl-1 text-3xs leading-none text-muted-foreground"
                style={{ top: `${Math.max(4, 98 - scale(v) * 94)}%` }}
              >
                {format(v)}
              </span>
            ))}
          </>
        ) : (
          <span className="absolute inset-0 grid place-items-center text-2xs text-muted-foreground">
            {empty}
          </span>
        )}
        {hover !== null && has ? (
          <div
            className={cn(
              "pointer-events-none absolute top-1 z-20 min-w-28 rounded-md border border-border bg-popover px-2 py-1 text-2xs text-popover-foreground shadow-md",
              hover > n / 2 ? "left-1" : "right-1",
            )}
          >
            <div className="text-muted-foreground">{timeLabel(times[hover]!)}</div>
            {[...bars, ...lines].map((s) => (
              <div key={s.label} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1">
                  <Swatch color={s.color} />
                  {s.label}
                </span>
                <span className="font-medium">
                  {finite(s.values[hover]) ? format(s.values[hover]!) : "–"}
                </span>
              </div>
            ))}
            {marks
              .filter((m) => Math.floor((m.at - times[0]!) / step) === hover)
              .slice(0, 3)
              .map((m) => (
                <div key={`${m.at}${m.label}`} className="max-w-48 truncate text-muted-foreground">
                  {m.label}
                </div>
              ))}
          </div>
        ) : null}
      </div>
      <div className="flex justify-between gap-2 pt-0.5 text-3xs leading-none text-muted-foreground">
        <span>{n ? timeLabel(times[0]!) : ""}</span>
        <span>{n > 4 ? timeLabel(times[Math.floor(n / 2)]!) : ""}</span>
        <span>{n ? timeLabel(times[n - 1]!) : ""}</span>
      </div>
    </div>
  );
}, sameValue);

export function Swatch({ color }: { color: string }) {
  return <span className="inline-block size-2 shrink-0 rounded-xs" style={{ background: color }} />;
}

export function Legend({ series }: { series: ReadonlyArray<{ label: string; color: string }> }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-3xs text-muted-foreground">
      {series.map((s) => (
        <span key={s.label} className="flex items-center gap-1">
          <Swatch color={s.color} />
          {s.label}
        </span>
      ))}
    </span>
  );
}

/** A bare trend for a list row. */
export const Spark = memo(function Spark({
  values,
  errors,
  color = INK.quiet,
  className,
}: {
  values: ReadonlyArray<number | null>;
  errors?: ReadonlyArray<number> | undefined;
  color?: string;
  className?: string;
}) {
  const [box, near] = useNearScreen();
  const nums = near ? values.map((v) => v ?? 0) : [];
  const max = Math.max(1, ...nums);
  const bad = errors?.map((e, i) => (e > 0 ? (nums[i] ?? 0) : 0));
  return (
    <svg
      ref={box}
      viewBox={`0 0 ${Math.max(1, values.length) * 10} 100`}
      preserveAspectRatio="none"
      className={cn("block h-4 w-full", className)}
      aria-hidden
    >
      {near ? (
        <>
          <path
            d={`M0 99.5H${values.length * 10}`}
            stroke="var(--viz-grid)"
            vectorEffect="non-scaling-stroke"
          />
          <path d={barPath(nums, [], max)} fill={color} />
          {bad ? <path d={barPath(bad, [], max)} fill={INK.err} /> : null}
        </>
      ) : null}
    </svg>
  );
}, sameValue);

/** One cell per bucket, filled by state: the shape uptime and check history share. */
export const Strip = memo(function Strip({
  cells,
  className,
  label,
  signal,
}: {
  cells: ReadonlyArray<"ok" | "warn" | "err" | "off" | number>;
  className?: string;
  label: string;
  signal?: string | undefined;
}) {
  const [box, near] = useNearScreen();
  const drawn = near ? cells : [];
  return (
    <svg
      ref={box}
      data-signal={signal}
      data-filled={cells.some((c) => c !== "off" && c !== 0) ? "true" : "false"}
      viewBox={`0 0 ${Math.max(1, cells.length) * 10} 100`}
      preserveAspectRatio="none"
      className={cn("block h-3 w-full", className)}
      role="img"
      aria-label={label}
    >
      {(["ok", "warn", "err", "off"] as const).map((state) => (
        <path
          key={state}
          d={drawn.map((c, i) => (c === state ? `M${i * 10} 0h8.6v100h-8.6z` : "")).join("")}
          fill={state === "off" ? "var(--viz-fill)" : INK[state]}
          fillOpacity={state === "ok" ? 0.65 : 1}
        />
      ))}
      {drawn.map((c, i) =>
        typeof c === "number" ? (
          <path
            // oxlint-disable-next-line react/no-array-index-key -- a cell is its position in time
            key={i}
            d={`M${i * 10} 0h8.6v100h-8.6z`}
            fill={c > 0 ? "var(--viz-1)" : "var(--viz-fill)"}
            fillOpacity={c > 0 ? 0.18 + 0.82 * c : 1}
          />
        ) : null,
      )}
    </svg>
  );
}, sameValue);

const asIs = (label: string) => label;

/** Ranked labels with their share; the bar sits behind the row so no height is spent on it. */
export function BarList({
  rows,
  total,
  limit = 8,
  format = fmtCount,
  color = "var(--viz-1)",
  signal,
  label = asIs,
}: {
  rows: ReadonlyArray<readonly [string, number]>;
  total?: number | undefined;
  limit?: number;
  format?: (v: number) => string;
  color?: string;
  signal?: string | undefined;
  label?: (raw: string) => string;
}) {
  const all = total ?? rows.reduce((t, [, v]) => t + v, 0);
  const max = Math.max(1, ...rows.map(([, v]) => v));
  return (
    <ul data-signal={signal} data-filled={rows.length ? "true" : "false"} className="text-2xs">
      {rows.slice(0, limit).map(([name, value]) => (
        <li key={name} className="relative flex h-5 items-center justify-between gap-2 px-1">
          <span
            aria-hidden
            className="absolute inset-y-0.5 left-0 rounded-r-sm opacity-20"
            style={{ width: `${(value / max) * 100}%`, background: color }}
          />
          <span className="relative min-w-0 truncate text-foreground">{label(name)}</span>
          <span className="relative flex shrink-0 gap-2">
            <span className="font-medium text-foreground">{format(value)}</span>
            <span className="w-9 text-right text-muted-foreground">
              {all ? `${Math.round((value / all) * 100)}%` : ""}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Upright bars with a label under some of them: latency buckets, days, hours. */
export function Columns({
  values,
  labels,
  color = "var(--viz-1)",
  className,
  signal,
  format = fmtCount,
}: {
  values: ReadonlyArray<number>;
  labels: ReadonlyArray<string>;
  color?: string;
  className?: string;
  signal?: string | undefined;
  format?: (v: number) => string;
}) {
  const max = Math.max(1, ...values);
  const peak = values.indexOf(max);
  return (
    <div
      data-signal={signal}
      data-filled={values.some(Boolean) ? "true" : "false"}
      className={cn("flex min-h-20 items-stretch gap-px", className)}
    >
      {values.map((value, i) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- fixed buckets in order
          key={i}
          className="@container flex min-w-0 flex-1 flex-col justify-end"
        >
          {/* A number that will not fit its column is left off, except the tallest. */}
          <span
            className={cn(
              "self-center text-3xs leading-tight whitespace-nowrap text-muted-foreground",
              i !== peak && "hidden @min-[1.5rem]:block",
            )}
          >
            {value ? format(value) : ""}
          </span>
          <span
            className="rounded-t-xs"
            style={{
              height: `${(value / max) * 68}%`,
              minHeight: value ? 2 : 0,
              background: color,
            }}
          />
          <span className="h-3 overflow-visible border-t border-border text-3xs leading-tight whitespace-nowrap text-muted-foreground">
            {labels[i]}
          </span>
        </div>
      ))}
    </div>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="text-2xs text-muted-foreground">{children}</p>;
}
