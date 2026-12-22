import type { ReactNode } from "react";
import { isElectron } from "../../../env";
import { SidebarInset } from "../../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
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
    <SidebarInset className="relative flex h-full min-h-0 flex-col">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between gap-3 border-b border-border/80 bg-background/95 backdrop-blur-xs"
      >
        <div className="flex min-w-0 items-center gap-2 text-sm">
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

      <div className="scrollbar-gutter-both flex-1 overflow-y-auto px-4 py-3.5 sm:px-5">
        <div className="mx-auto flex max-w-380 flex-col gap-3.5">{children}</div>
      </div>

      {statusLeft || statusRight ? (
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-card px-4 py-1.5 text-2xs text-muted-foreground">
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
      className={`flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/85 bg-card p-3.5 shadow-xs ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">{title}</h2>
          {subtitle ? <p className="text-2xs text-muted-foreground">{subtitle}</p> : null}
        </div>
        {right ? <div className="flex shrink-0 items-center gap-1.5">{right}</div> : null}
      </div>
      {children}
      {footer ? (
        <div className="mt-auto border-t border-border/70 pt-2 text-2xs text-muted-foreground">
          {footer}
        </div>
      ) : null}
    </section>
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
      className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-2xs font-semibold leading-none whitespace-nowrap ${TONE_CLS[tone]} ${className}`}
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
    <div className="inline-flex items-center rounded-lg border border-border/80 bg-muted/55 p-0.5 text-2xs">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors ${
              active
                ? "bg-card text-foreground shadow-xs"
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
      ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
      : "border-border/85 bg-card text-foreground hover:bg-muted/70";
  const button = (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${cls}`}
    >
      {children}
    </button>
  );
  if (!title) return button;
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup>{title}</TooltipPopup>
    </Tooltip>
  );
}
