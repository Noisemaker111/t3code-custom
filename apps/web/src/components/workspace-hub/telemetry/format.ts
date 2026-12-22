// One number style for the whole page: three significant figures, always with a unit or a column
// head that names it. Times are Detroit 12-hour.

const sig = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
const trim = (s: string) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);

export const DASH = "–";

export function ms(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  if (value >= 3_600_000) return `${trim(sig(value / 3_600_000))}h`;
  if (value >= 60_000) return `${trim(sig(value / 60_000))}m`;
  if (value >= 1000) return `${trim(sig(value / 1000))}s`;
  if (value >= 100) return `${value.toFixed(0)}ms`;
  return `${trim(value >= 10 ? value.toFixed(0) : value.toFixed(1))}ms`;
}

export function count(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  const a = Math.abs(value);
  if (a >= 1e9) return `${trim(sig(value / 1e9))}B`;
  if (a >= 1e6) return `${trim(sig(value / 1e6))}M`;
  if (a >= 1e4) return `${trim(sig(value / 1e3))}K`;
  return Math.round(value).toLocaleString("en-US");
}

export function pct(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return DASH;
  if (ratio === 0) return "0%";
  if (ratio >= 1) return "100%";
  const v = ratio * 100;
  if (v < 0.1) return "<0.1%";
  // A near-perfect uptime must not round up to a clean 100.
  return `${v > 99 ? (Math.floor(v * 100) / 100).toFixed(2) : v.toFixed(1)}%`;
}

export function bytes(value: number): string {
  if (value >= 1e12) return `${trim(sig(value / 1e12))} TB`;
  if (value >= 1e9) return `${trim(sig(value / 1e9))} GB`;
  if (value >= 1e6) return `${trim(sig(value / 1e6))} MB`;
  if (value >= 1e3) return `${trim(sig(value / 1e3))} KB`;
  return `${Math.round(value)} B`;
}

export const usd = (value: number) => (value >= 1000 ? `$${count(value)}` : `$${value.toFixed(0)}`);

const zone = "America/Detroit";
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  hour: "numeric",
  minute: "2-digit",
});
const hourOnly = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric" });
const dayOnly = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  month: "short",
  day: "numeric",
});
const stamp = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export const timeOf = (at: number) => clock.format(at);
export const hourOf = (at: number) => hourOnly.format(at);
export const dayOf = (at: number) => dayOnly.format(at);
export const stampOf = (at: number) => stamp.format(at);
/** A `YYYY-MM-DD` bucket, which is a UTC day, without shifting it a day back in Detroit. */
export const dayKey = (key: string) => dayOnly.format(Date.parse(`${key}T12:00:00Z`));

export function ago(at: number, now: number): string {
  const s = Math.max(0, (now - at) / 1000);
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172_800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

export const sum = (list: ReadonlyArray<number>) => list.reduce((a, b) => a + b, 0);
export const last = <T>(list: ReadonlyArray<T>, n: number) =>
  list.slice(Math.max(0, list.length - n));
