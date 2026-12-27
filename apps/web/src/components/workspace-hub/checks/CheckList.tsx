// The runs, each with a bar as long as it took, or each check with its usual and longest time.
import { clockText, type CheckRun, type CheckSummary } from "@t3tools/shared/checkRuns";
import { XIcon } from "lucide-react";

import { cn } from "../../../lib/utils";
import { Input } from "../../ui/input";
import { Dot } from "../telemetry/bits";
import { stampOf } from "../telemetry/format";
import { HubSegmented } from "../ui";
import type { ChecksList, ChecksSearch, ChecksSort } from "./useChecks";

type Change = (next: Partial<Record<keyof ChecksSearch, string | number | undefined>>) => void;

const SORTS: ReadonlyArray<{ value: ChecksSort; label: string }> = [
  { value: "newest", label: "Newest" },
  { value: "longest", label: "Longest" },
  { value: "checks", label: "By check" },
];

const selectClass =
  "h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-2xs text-foreground";

export function ListControls({
  data,
  search,
  onChange,
}: {
  data: ChecksList | null;
  search: ChecksSearch;
  onChange: Change;
}) {
  const repos = [...new Set((data?.checks ?? []).map((c) => c.repo))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (search.repo && !repos.includes(search.repo)) repos.unshift(search.repo);
  return (
    <div className="sticky top-0 z-10 flex flex-col gap-1.5 border-b border-border bg-background px-3 py-2">
      <div className="flex items-center gap-2">
        <HubSegmented
          options={SORTS}
          value={search.sort ?? "newest"}
          onChange={(sort) => onChange({ sort: sort === "newest" ? undefined : sort })}
        />
        <Input
          size="sm"
          type="search"
          aria-label="Find a run"
          placeholder="Find"
          defaultValue={search.text ?? ""}
          onChange={(event) => onChange({ text: event.currentTarget.value || undefined })}
        />
      </div>
      <div className="flex gap-1.5">
        <select
          aria-label="Project"
          className={selectClass}
          value={search.repo ?? ""}
          onChange={(event) =>
            onChange({ repo: event.currentTarget.value || undefined, check: undefined })
          }
        >
          <option value="">Every project</option>
          {repos.map((repo) => (
            <option key={repo}>{repo}</option>
          ))}
        </select>
        <select
          aria-label="Since"
          className={selectClass}
          value={search.days ?? ""}
          onChange={(event) => onChange({ days: Number(event.currentTarget.value) || undefined })}
        >
          <option value="">All time</option>
          <option value="1">Last day</option>
          <option value="7">Last week</option>
          <option value="30">Last month</option>
        </select>
        <select
          aria-label="Result"
          className={selectClass}
          value={search.state ?? ""}
          onChange={(event) => onChange({ state: event.currentTarget.value || undefined })}
        >
          <option value="">Any result</option>
          <option value="pass">Passed</option>
          <option value="fail">Failed</option>
          <option value="cancelled">Cancelled</option>
          <option value="running">Running</option>
        </select>
      </div>
      {search.check ? (
        <button
          type="button"
          onClick={() => onChange({ check: undefined })}
          className="flex w-fit cursor-pointer items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-2xs"
        >
          Only {search.check} <XIcon className="size-3" aria-label="Show every check" />
        </button>
      ) : null}
    </div>
  );
}

/** The bar under a row: its length against the longest one shown. */
function Length({ ratio, failed }: { ratio: number; failed: boolean }) {
  return (
    <span aria-hidden className="mt-1 block h-1 overflow-hidden rounded-xs bg-(--viz-fill)">
      <span
        className={cn("block h-full min-w-0.5", failed ? "bg-destructive" : "bg-(--viz-1)")}
        style={{ width: `${Math.min(1, ratio) * 100}%` }}
      />
    </span>
  );
}

const lengthOf = (run: CheckRun) =>
  run.state === "running"
    ? "running"
    : run.ms
      ? clockText(run.ms)
      : run.detail === "waiting"
        ? "not read yet"
        : "never ran";

const rowClass =
  "block w-full cursor-pointer border-b border-border px-3 py-1.5 text-left hover:bg-muted";

export function CheckList({
  data,
  search,
  onChange,
  onMore,
}: {
  data: ChecksList | null;
  search: ChecksSearch;
  onChange: Change;
  onMore: () => void;
}) {
  if (!data) return <p className="p-3 text-xs text-muted-foreground">Reading the runs…</p>;
  if (search.sort === "checks") return <Checks data={data} search={search} onChange={onChange} />;
  if (!data.runs.length)
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {data.size.runs
          ? "No runs match."
          : "Asking GitHub for every run. The first take a minute."}
      </p>
    );
  const longest = Math.max(1, ...data.runs.map((r) => r.ms));
  return (
    <div>
      {data.runs.map((run) => (
        <button
          key={run.id}
          type="button"
          aria-current={run.id === search.run}
          onClick={() => onChange({ run: run.id })}
          className={cn(rowClass, run.id === search.run && "bg-accent hover:bg-accent")}
        >
          <span className="flex items-baseline gap-1.5 text-xs">
            {run.state === "fail" ? <Dot tone="err" /> : null}
            <span className="min-w-0 truncate font-semibold">{run.repo}</span>
            <span className="max-w-[60%] shrink-0 truncate text-muted-foreground">{run.check}</span>
            <span className="ml-auto shrink-0 font-semibold">{lengthOf(run)}</span>
          </span>
          <span className="flex items-baseline gap-2 text-3xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {run.title === run.check ? run.branch : run.title}
            </span>
            <span className="ml-auto shrink-0">
              {run.state === "fail" ? "failed · " : run.state === "cancelled" ? "cancelled · " : ""}
              {stampOf(run.startedAt)}
            </span>
          </span>
          <Length ratio={run.ms / longest} failed={run.state === "fail"} />
        </button>
      ))}
      {data.runs.length < data.total ? (
        <button
          type="button"
          onClick={onMore}
          className="w-full cursor-pointer px-3 py-2 text-left text-2xs text-muted-foreground underline"
        >
          Show more of {data.total.toLocaleString("en-US")}
        </button>
      ) : null}
    </div>
  );
}

function Checks({
  data,
  search,
  onChange,
}: {
  data: ChecksList;
  search: ChecksSearch;
  onChange: Change;
}) {
  const word = search.text?.toLowerCase() ?? "";
  const rows = data.checks
    .filter((c) => !search.repo || c.repo === search.repo)
    .filter((c) => `${c.repo} ${c.check}`.toLowerCase().includes(word))
    .sort((a, b) => b.medianMs - a.medianMs);
  const longest = Math.max(1, ...rows.map((c) => c.medianMs));
  if (!rows.length) return <p className="p-3 text-xs text-muted-foreground">No checks match.</p>;
  return (
    <div>
      {rows.map((c: CheckSummary) => (
        <button
          key={`${c.repo} ${c.check}`}
          type="button"
          onClick={() => onChange({ repo: c.repo, check: c.check, sort: "longest" })}
          className={rowClass}
        >
          <span className="flex items-baseline gap-1.5 text-xs">
            <span className="min-w-0 truncate font-semibold">{c.repo}</span>
            <span className="max-w-[60%] shrink-0 truncate text-muted-foreground">{c.check}</span>
            <span className="ml-auto shrink-0 font-semibold">{clockText(c.medianMs)} usual</span>
          </span>
          <span className="flex items-baseline gap-2 text-3xs text-muted-foreground">
            <span>
              {c.runs.toLocaleString("en-US")} {c.runs === 1 ? "run" : "runs"}
              {c.failed ? `, ${c.failed} failed` : ""}
            </span>
            <span className="ml-auto">
              longest {clockText(c.longestMs)} · {clockText(c.totalMs)} in all
            </span>
          </span>
          <Length ratio={c.medianMs / longest} failed={false} />
        </button>
      ))}
    </div>
  );
}
