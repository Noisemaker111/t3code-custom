import type { ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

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
