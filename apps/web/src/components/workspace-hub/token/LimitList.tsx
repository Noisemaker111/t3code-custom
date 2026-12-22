// Everything with a limit, most used first, grouped by who sells it.
import { cn } from "../../../lib/utils";
import { Dot, TONE_TEXT } from "../telemetry/bits";
import { GroupHead, Meter } from "../wall/parts";
import { GROUPS, type Limit } from "./model";

function LimitRow({
  limit,
  active,
  onSelect,
}: {
  limit: Limit;
  active: boolean;
  onSelect: () => void;
}) {
  const unused = limit.entry && !limit.entry.inUse;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active}
      className={cn(
        "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-0.5 text-left text-2xs hover:bg-muted",
        "[contain-intrinsic-size:auto_2.25rem] [content-visibility:auto]",
        active && "bg-accent",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Dot tone={limit.tone} />
        <span className={cn("truncate font-medium", unused && "text-muted-foreground")}>
          {limit.name}
        </span>
      </span>
      <span className={cn("text-right", TONE_TEXT[limit.tone])}>{limit.left}</span>
      <Meter ratio={limit.used} tone={limit.tone} className="ml-3" />
      <span className="max-w-56 truncate text-right text-3xs text-muted-foreground">
        {limit.when || (unused ? "not in use" : "")}
      </span>
    </button>
  );
}

export function LimitList({
  limits,
  selected,
  onSelect,
}: {
  limits: ReadonlyArray<Limit>;
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const down = limits.filter((l) => l.tone === "err").length;
  const near = limits.filter((l) => l.tone === "warn").length;
  return (
    <div
      data-signal="tokens.limits"
      data-filled={limits.length ? "true" : "false"}
      className="pb-4"
    >
      <button
        type="button"
        onClick={() => onSelect(null)}
        aria-current={selected === null}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center justify-between px-3 text-left text-xs font-semibold hover:bg-muted",
          selected === null && "bg-accent",
        )}
      >
        <span>Everything</span>
        <span className="text-2xs font-normal text-muted-foreground">
          {down} used up · {near} running low
        </span>
      </button>
      {GROUPS.map(([group, title]) => {
        const rows = limits.filter((l) => l.group === group);
        if (!rows.length) return null;
        return (
          <div key={group}>
            <GroupHead>
              {title} · {rows.length}
            </GroupHead>
            {rows.map((limit) => (
              <LimitRow
                key={limit.key}
                limit={limit}
                active={selected === limit.key}
                onSelect={() => onSelect(limit.key)}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}
