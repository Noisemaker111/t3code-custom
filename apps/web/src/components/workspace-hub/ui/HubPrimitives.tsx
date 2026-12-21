import type { ReactNode } from "react";
import { isElectron } from "../../../env";
import { SidebarInset } from "../../ui/sidebar";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";

export function HubPage({
  title,
  subtitle,
  headerCenter,
  headerRight,
  statusLeft,
  statusRight,
  children,
}: {
  title: string;
  subtitle?: string;
  headerCenter?: ReactNode;
  headerRight?: ReactNode;
  statusLeft?: ReactNode;
  statusRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SidebarInset className="relative flex h-full min-h-0 flex-col bg-background text-foreground">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between gap-3 border-b border-border/80 bg-background/95 backdrop-blur-xs"
      >
        <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
          <span className="shrink-0 whitespace-nowrap font-semibold tracking-tight text-foreground">
            {title}
          </span>
          {subtitle ? (
            <>
              <span className="shrink-0 text-muted-foreground/60">/</span>
              <span className="hidden truncate whitespace-nowrap font-medium text-muted-foreground xl:inline">
                {subtitle}
              </span>
            </>
          ) : null}
          {headerCenter ? (
            <div className="ml-2 hidden shrink-0 items-center lg:flex [-webkit-app-region:no-drag]">
              {headerCenter}
            </div>
          ) : null}
        </div>
        {headerRight ? (
          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            {headerRight}
          </div>
        ) : null}
      </WorkspacePageHeader>

      <div className="flex-1 overflow-y-auto px-4 py-3.5 sm:px-5">
        <div className="mx-auto flex max-w-[1520px] flex-col gap-3.5">{children}</div>
      </div>

      {statusLeft || statusRight ? (
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-card px-4 py-1.5 text-[11.5px] text-muted-foreground">
          <div className="truncate">{statusLeft}</div>
          <div className="shrink-0 tabular-nums">{statusRight}</div>
        </footer>
      ) : null}
    </SidebarInset>
  );
}

export function HubPanel({
  title,
  subtitle,
  right,
  footer,
  className = "",
  children,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  footer?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/85 bg-card p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[13.5px] font-semibold tracking-tight text-foreground">{title}</h2>
          {subtitle ? <p className="text-[11.5px] text-muted-foreground">{subtitle}</p> : null}
        </div>
        {right ? <div className="flex shrink-0 items-center gap-1.5">{right}</div> : null}
      </div>
      {children}
      {footer ? (
        <div className="mt-auto border-t border-border/70 pt-2 text-[11.5px] text-muted-foreground">
          {footer}
        </div>
      ) : null}
    </section>
  );
}

export function HubKpiCard({
  label,
  value,
  unit,
  sub,
  right,
  tone,
  onClick,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  right?: ReactNode;
  tone?: "default" | "err" | "warn";
  onClick?: () => void;
}) {
  const valueColor =
    tone === "err"
      ? "text-destructive"
      : tone === "warn"
        ? "text-amber-600 dark:text-amber-400"
        : "text-foreground";
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={`flex min-w-0 flex-col gap-1 rounded-xl border border-border/85 bg-card px-3.5 py-3 text-left shadow-[0_1px_2px_rgba(15,23,42,0.03)] ${
        onClick ? "cursor-pointer transition-colors hover:border-foreground/25" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[12px] font-medium text-muted-foreground">{label}</span>
        {right}
      </div>
      <div className="flex items-baseline gap-1.5">
        <span
          className={`text-[22px] font-bold leading-tight tracking-tight tabular-nums ${valueColor}`}
        >
          {value}
        </span>
        {unit ? (
          <span className="text-[12.5px] font-medium text-muted-foreground">{unit}</span>
        ) : null}
      </div>
      {sub ? <div className="truncate text-[11.5px] text-muted-foreground">{sub}</div> : null}
    </Tag>
  );
}

export type HubTone = "neutral" | "ok" | "warn" | "err" | "info" | "accent";

const TONE_CLS: Record<HubTone, string> = {
  neutral: "bg-muted text-muted-foreground border-transparent",
  ok: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/20",
  warn: "bg-amber-500/14 text-amber-700 dark:text-amber-300 border-amber-500/25",
  err: "bg-red-500/12 text-red-700 dark:text-red-300 border-red-500/25",
  info: "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25",
  accent: "bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/25",
};

export function HubBadge({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: HubTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px] font-semibold leading-none whitespace-nowrap ${TONE_CLS[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function HubSegmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="inline-flex items-center rounded-lg border border-border/80 bg-muted/55 p-0.5 text-[11.5px]">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`whitespace-nowrap rounded-[6px] px-2.5 py-1 font-medium transition-colors ${
              active
                ? "bg-card text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function HubDateRangePill({ days }: { days: number }) {
  const now = new Date();
  const start = new Date(now.getTime() - (days - 1) * 86400e3);
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
    }).format(d);
  return (
    <span className="hidden items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1 text-[11.5px] font-medium tabular-nums text-muted-foreground sm:inline-flex">
      <span>{fmt(start)}</span>
      <span>–</span>
      <span>{fmt(now)}</span>
    </span>
  );
}

export function HubButton({
  variant = "outline",
  disabled,
  title,
  onClick,
  children,
}: {
  variant?: "outline" | "primary";
  disabled?: boolean;
  title?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const cls =
    variant === "primary"
      ? "border-transparent bg-[#d9480f] text-white hover:brightness-95"
      : "border-border/85 bg-card text-foreground hover:bg-muted/70";
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-50 ${cls}`}
    >
      {children}
    </button>
  );
}

export function HubQuotaSegments({
  label,
  valueLabel,
  pct,
  status,
  segments = 16,
}: {
  label: string;
  valueLabel: string;
  pct: number;
  status?: string;
  segments?: number;
}) {
  const clamped = Math.min(100, Math.max(0, pct));
  const filled = Math.round((clamped / 100) * segments);
  const fillCls = clamped >= 90 ? "bg-red-500" : clamped >= 70 ? "bg-amber-500" : "bg-blue-500";
  return (
    <div className="grid grid-cols-[minmax(0,118px)_56px_minmax(0,1fr)_52px] items-center gap-2 text-[11.5px]">
      <span className="truncate font-medium text-foreground" title={label}>
        {label}
      </span>
      <span className="text-right tabular-nums text-muted-foreground">{valueLabel}</span>
      <div
        className="grid h-2 gap-0.5"
        style={{ gridTemplateColumns: `repeat(${segments}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: segments }, (_, i) => (
          <span key={i} className={`rounded-[2px] ${i < filled ? fillCls : "bg-muted"}`} />
        ))}
      </div>
      <span
        className={`text-right font-medium ${
          clamped >= 90
            ? "text-destructive"
            : clamped >= 70
              ? "text-amber-600 dark:text-amber-400"
              : "text-emerald-600 dark:text-emerald-400"
        }`}
      >
        {status ?? (clamped >= 90 ? "Limited" : clamped >= 70 ? "High" : "OK")}
      </span>
    </div>
  );
}

export function HubShareBar({
  label,
  detail,
  pct,
  color,
  rightText,
}: {
  label: string;
  detail?: string;
  pct: number;
  color: string;
  rightText: string;
}) {
  return (
    <div className="grid grid-cols-[118px_minmax(0,1fr)_66px] items-center gap-2.5 text-[12px]">
      <span className="truncate font-medium text-foreground" title={label}>
        {label}
      </span>
      <div className="flex items-center gap-2">
        <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted/80">
          <div
            className="h-full rounded-full"
            style={{ width: `${Math.max(3, Math.min(100, pct))}%`, background: color }}
          />
        </div>
        {detail ? (
          <span className="hidden max-w-28 truncate text-[11px] text-muted-foreground 2xl:inline">
            {detail}
          </span>
        ) : null}
      </div>
      <span className="whitespace-nowrap text-right font-semibold tabular-nums text-foreground">
        {rightText}
      </span>
    </div>
  );
}
