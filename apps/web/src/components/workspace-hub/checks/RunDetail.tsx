// One run taken apart: what kind of work the time went to, the same check's other runs, and every
// part on one time line. Parts can be opened, picked and copied.
import {
  clockText,
  explain,
  flatParts,
  handoff,
  kindName,
  timeByKind,
  type CheckDetail,
  type CheckPart,
  type CheckRun,
  type PartKind,
} from "@t3tools/shared/checkRuns";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { writeTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { stampOf } from "../telemetry/format";
import { HubSegmented } from "../ui";
import { Tip } from "../wall/parts";
import { readLog } from "./useChecks";

const INK: Record<PartKind, string> = {
  test: "var(--viz-1)",
  score: "var(--viz-2)",
  build: "var(--viz-3)",
  lint: "color-mix(in srgb, var(--viz-1) 50%, transparent)",
  setup: "color-mix(in srgb, var(--foreground) 38%, transparent)",
  cleanup: "color-mix(in srgb, var(--foreground) 24%, transparent)",
  other: "color-mix(in srgb, var(--foreground) 24%, transparent)",
  quiet:
    "repeating-linear-gradient(135deg, color-mix(in srgb, var(--foreground) 30%, transparent) 0 2px, transparent 2px 5px)",
};

/** A part smaller than this share of the run is folded away until asked for. */
const SMALL = 1 / 200;
const LOG_SHOWN = 60;

type Order = "time" | "largest";

function useCopied() {
  const [copied, setCopied] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the word "Copied" goes back after two seconds, on a timer
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async (what: string, text: string) => {
    const done = await writeTextToClipboard(text).then(
      (ok) => ok,
      () => false,
    );
    setCopied(done ? what : "failed");
  };
  return { copied, copy };
}

export function RunDetail({
  run,
  around,
  onOpen,
}: {
  run: CheckDetail;
  around: ReadonlyArray<CheckRun>;
  onOpen: (id: string) => void;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [order, setOrder] = useState<Order>("time");
  const [small, setSmall] = useState(false);
  const { copied, copy } = useCopied();
  const kinds = timeByKind(run.parts);
  const work = kinds.reduce((sum, k) => sum + k.ms, 0);
  // One job needs no row of its own.
  const top =
    run.parts.length === 1 && run.parts[0]!.children.length ? run.parts[0]!.children : run.parts;
  const chosen = flatParts(run.parts)
    .filter((p) => picked.has(p.id))
    .map((p) => p.id);
  const pick = (id: string) =>
    setPicked((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const copyLogs = async () => {
    const logs = await Promise.all(
      chosen.map(async (id) => [id, (await readLog(run.id, id).catch(() => null)) ?? ""] as const),
    );
    await copy("logs", handoff(run, chosen, Object.fromEntries(logs)));
  };
  return (
    <div className="flex min-h-full flex-col">
      <header className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 pt-3 pb-2">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-base font-semibold tracking-tight">
            {run.repo} <span className="font-normal text-muted-foreground">{run.check}</span>
          </h2>
          <p className="text-xs [overflow-wrap:anywhere]">{run.title}</p>
          <p className="text-2xs text-muted-foreground">
            <span className={cn(run.state === "fail" && "font-semibold text-destructive")}>
              {run.state === "pass" ? "Passed" : run.state === "fail" ? "Failed" : run.state}
            </span>
            {` · ${stampOf(run.startedAt)}${run.branch ? ` · ${run.branch}` : ""} · ${run.event.replaceAll("_", " ")}`}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="mr-2 text-2xl font-semibold tracking-tight">
            {run.ms ? clockText(run.ms) : "–"}
          </span>
          <Button size="xs" variant="outline" onClick={() => void copy("run", handoff(run))}>
            {copied === "run" ? "Copied" : "Copy breakdown"}
          </Button>
          {run.url ? (
            <Button
              size="icon-xs"
              variant="outline"
              aria-label="Open on GitHub"
              render={<a href={run.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon />
            </Button>
          ) : null}
        </div>
      </header>

      {kinds.length ? (
        <section className="px-4 pb-3" aria-label="Where the time went">
          <div className="flex h-5 gap-px overflow-hidden rounded-sm">
            {kinds.map((k) => (
              <Tip key={k.kind} text={`${kindName(k.kind)}: ${clockText(k.ms)}`}>
                <span
                  className="block h-full min-w-px"
                  style={{ width: `${(k.ms / work) * 100}%`, background: INK[k.kind] }}
                />
              </Tip>
            ))}
          </div>
          <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-2xs">
            {kinds.map((k) => (
              <li key={k.kind} className="flex items-center gap-1.5">
                <Swatch kind={k.kind} />
                {kindName(k.kind)} <span className="font-semibold">{clockText(k.ms)}</span>
                <span className="text-muted-foreground">{Math.round((k.ms / work) * 100)}%</span>
              </li>
            ))}
          </ul>
          {work > run.ms * 1.05 ? (
            <p className="mt-1 text-3xs text-muted-foreground">
              Adds up to {clockText(work)} of work in {clockText(run.ms)}, because some ran side by
              side.
            </p>
          ) : null}
        </section>
      ) : null}

      <Around run={run} around={around} onOpen={onOpen} />

      {top.length ? (
        <section className="flex-1 border-t border-border" aria-label="Every part">
          <div className="flex flex-wrap items-center gap-2 px-4 py-2">
            <h3 className="text-xs font-semibold">Every part</h3>
            <HubSegmented<Order>
              options={[
                { value: "time", label: "In order" },
                { value: "largest", label: "Largest" },
              ]}
              value={order}
              onChange={setOrder}
            />
            <label className="flex items-center gap-1.5 text-2xs">
              <Checkbox checked={small} onCheckedChange={(on) => setSmall(on)} />
              Show tiny parts
            </label>
          </div>
          <Parts view={{ run, order, small, picked, pick }} parts={top} depth={0} />
        </section>
      ) : (
        <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground">
          {run.state === "running"
            ? "Still running. Its parts appear when it ends."
            : run.detail === "waiting"
              ? "GitHub could not be asked for this run's parts just now."
              : "It ended before any job started, or GitHub no longer has its parts."}
        </p>
      )}

      {chosen.length ? (
        <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-border bg-background px-4 py-2">
          <span className="text-xs font-semibold">
            {chosen.length} {chosen.length === 1 ? "part" : "parts"} picked
          </span>
          <Button size="xs" onClick={() => void copy("parts", handoff(run, chosen))}>
            {copied === "parts" ? "Copied" : "Copy for an agent"}
          </Button>
          {run.detail === "log" ? (
            <Button size="xs" variant="outline" onClick={() => void copyLogs()}>
              {copied === "logs" ? "Copied" : "Copy with logs"}
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={() => setPicked(new Set())}>
            Clear
          </Button>
          {copied === "failed" ? (
            <span className="text-2xs text-destructive">The browser refused to copy.</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const Swatch = ({ kind }: { kind: PartKind }) => (
  <span aria-hidden className="size-2 shrink-0 rounded-xs" style={{ background: INK[kind] }} />
);

/** The same check's latest runs, oldest first, so a slow one stands out from its usual. */
function Around({
  run,
  around,
  onOpen,
}: {
  run: CheckRun;
  around: ReadonlyArray<CheckRun>;
  onOpen: (id: string) => void;
}) {
  const runs = around.filter((r) => r.ms > 0).toReversed();
  if (runs.length < 3) return null;
  const longest = Math.max(...runs.map((r) => r.ms));
  return (
    <section className="border-t border-border px-4 py-2" aria-label="The same check's latest runs">
      <h3 className="flex items-baseline justify-between text-2xs text-muted-foreground">
        <span>The last {runs.length} runs of this check</span>
        <span>longest {clockText(longest)}</span>
      </h3>
      <div className="mt-1 flex h-10 items-end gap-px">
        {runs.map((r) => (
          <Tip key={r.id} text={`${clockText(r.ms)}, ${stampOf(r.startedAt)}: ${r.title}`}>
            <button
              type="button"
              aria-label={`${clockText(r.ms)}, ${stampOf(r.startedAt)}`}
              onClick={() => onOpen(r.id)}
              className="flex h-full max-w-4 min-w-0 flex-1 cursor-pointer items-end hover:bg-muted"
            >
              <span
                className={cn(
                  "block w-full",
                  r.id === run.id
                    ? "bg-foreground"
                    : r.state === "fail"
                      ? "bg-destructive/60"
                      : "bg-foreground/25",
                )}
                style={{ height: `${Math.max(4, (r.ms / longest) * 100)}%` }}
              />
            </button>
          </Tip>
        ))}
      </div>
    </section>
  );
}

interface View {
  readonly run: CheckDetail;
  readonly order: Order;
  readonly small: boolean;
  readonly picked: ReadonlySet<string>;
  readonly pick: (id: string) => void;
}

function Parts({
  view,
  parts,
  depth,
  parentStart = 0,
}: {
  view: View;
  parts: ReadonlyArray<CheckPart>;
  depth: number;
  parentStart?: number;
}) {
  const [all, setAll] = useState(false);
  const least = view.small || all ? 0 : view.run.ms * SMALL;
  const shown = parts.filter((p) => p.ms >= least || p.state === "fail");
  const hidden = parts.length - shown.length;
  const rows = view.order === "largest" ? shown.toSorted((a, b) => b.ms - a.ms) : shown;
  return (
    <>
      {rows.map((p) => (
        <Part key={p.id} view={view} part={p} depth={depth} parentStart={parentStart} />
      ))}
      {hidden ? (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="block w-full cursor-pointer border-t border-border py-1 pr-4 text-left text-3xs text-muted-foreground hover:bg-muted"
          style={{ paddingLeft: `${2.75 + depth * 1}rem` }}
        >
          {hidden} tiny {hidden === 1 ? "part" : "parts"},{" "}
          {clockText(parts.reduce((sum, p) => sum + (p.ms < least ? p.ms : 0), 0))} in all
        </button>
      ) : null}
    </>
  );
}

const resultOf = (p: CheckPart) => {
  if (p.kind === "score" && p.passed !== undefined)
    return `${p.passed} of ${p.passed + (p.failed ?? 0)} match`;
  if (p.state === "fail") return p.failed ? `${p.failed} failed` : "failed";
  if (p.state === "cancelled") return "cancelled";
  return p.passed ? `${p.passed.toLocaleString("en-US")} passed` : "";
};

function Part({
  view,
  part,
  depth,
  parentStart,
}: {
  view: View;
  part: CheckPart;
  depth: number;
  parentStart: number;
}) {
  const { run } = view;
  const folds = part.children.length > 0;
  const [open, setOpen] = useState(folds && part.ms > run.ms / 5);
  const [about, setAbout] = useState(false);
  // Drawn from where its step began when the log only says how long it took.
  const start = part.startMs ?? parentStart;
  const left = (start / run.ms) * 100;
  const width = Math.min(100 - Math.min(left, 100), (part.ms / run.ms) * 100);
  const result = resultOf(part);
  return (
    <>
      <div
        className={cn(
          "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 border-t border-border py-1 pr-4 pl-4 text-2xs lg:grid-cols-[auto_minmax(0,5fr)_minmax(0,4fr)_5rem]",
          view.picked.has(part.id) ? "bg-accent" : "hover:bg-muted",
        )}
      >
        <Checkbox
          aria-label={`Pick ${part.name}`}
          checked={view.picked.has(part.id)}
          onCheckedChange={() => view.pick(part.id)}
        />
        <div className="flex min-w-0 items-center gap-1" style={{ paddingLeft: `${depth}rem` }}>
          <button
            type="button"
            aria-label={open ? "Fold" : "Unfold"}
            aria-expanded={open}
            disabled={!folds}
            onClick={() => setOpen((v) => !v)}
            className="shrink-0 cursor-pointer disabled:invisible"
          >
            <ChevronRightIcon className={cn("size-3.5", open && "rotate-90")} />
          </button>
          <button
            type="button"
            aria-expanded={about}
            onClick={() => setAbout((v) => !v)}
            className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 text-left"
          >
            <span className="min-w-0 truncate">{part.name}</span>
            {result ? (
              <span
                className={cn(
                  "shrink-0 text-3xs",
                  part.state === "fail"
                    ? "font-semibold text-destructive"
                    : "text-muted-foreground",
                )}
              >
                {result}
              </span>
            ) : null}
          </button>
        </div>
        <span className="text-right font-semibold whitespace-nowrap lg:order-last">
          {clockText(part.ms)}
        </span>
        <Tip
          text={`${kindName(part.kind)}${part.startMs === null ? "; the log says how long it took, not when it ran" : ""}`}
        >
          <span
            className={cn(
              "relative block h-3 bg-(--viz-fill) max-lg:col-span-2 max-lg:col-start-2 max-lg:mt-0.5 max-lg:h-1.5",
              part.startMs === null && "opacity-60",
            )}
          >
            <span
              className="absolute inset-y-0 block min-w-0.5 rounded-xs"
              style={{
                left: `${left}%`,
                width: `${width}%`,
                background: part.state === "fail" ? "var(--destructive)" : INK[part.kind],
              }}
            />
          </span>
        </Tip>
      </div>
      {about ? <About run={run} part={part} /> : null}
      {open ? (
        <Parts view={view} parts={part.children} depth={depth + 1} parentStart={start} />
      ) : null}
    </>
  );
}

/** What a part is, the command it ran and the end of its log. */
function About({ run, part }: { run: CheckDetail; part: CheckPart }) {
  const [log, setLog] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  const { copied, copy } = useCopied();
  const has = run.detail === "log" && Boolean(part.log);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the part's log from the T3 server when it is opened
  useEffect(() => {
    if (!has) return;
    let live = true;
    void readLog(run.id, part.id).then(
      (text) => live && setLog(text ?? "No log kept."),
      () => live && setLog("The log could not be read."),
    );
    return () => {
      live = false;
    };
  }, [has, run.id, part.id]);
  const lines = log?.split("\n") ?? [];
  return (
    <div className="space-y-2 border-t border-border bg-muted/40 px-4 py-2 pl-11 text-2xs">
      <p>
        {explain(part)} {part.note}
      </p>
      <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>
          {kindName(part.kind)}
          {part.startMs === null ? "" : `, began ${clockText(part.startMs)} in`}, part {part.id}
        </span>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void copy("part", handoff(run, [part.id], log ? { [part.id]: log } : {}))}
        >
          {copied === "part" ? "Copied" : "Copy this part"}
        </Button>
      </p>
      {part.command ? (
        <pre className="max-h-48 overflow-auto rounded-sm bg-background p-2 font-mono text-3xs whitespace-pre-wrap select-text">
          {part.command}
        </pre>
      ) : null}
      {has ? (
        <>
          {lines.length > LOG_SHOWN ? (
            <button
              type="button"
              onClick={() => setWhole((v) => !v)}
              className="cursor-pointer text-3xs text-muted-foreground underline"
            >
              {whole ? `Show the last ${LOG_SHOWN} lines` : `Show all ${lines.length} lines`}
            </button>
          ) : null}
          <pre className="max-h-96 overflow-auto rounded-sm bg-background p-2 font-mono text-3xs whitespace-pre-wrap select-text">
            {log === null
              ? "Reading the log…"
              : (whole ? lines : lines.slice(-LOG_SHOWN)).join("\n")}
          </pre>
        </>
      ) : null}
    </div>
  );
}
