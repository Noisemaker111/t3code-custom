// What is running and what just ran: a table with stop and copy, and each machine's last minutes.
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { writeTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { hubPost, isHubProxied } from "../hubApi";
import { ms, stampOf, timeOf } from "../telemetry/format";
import { HubSegmented } from "../ui";
import { Clamp, DataTable, TextButton, Tip, type Column } from "../wall/parts";
import { elapsed, gb, hostOf, isPoolJob, projectOf } from "./model";
import type { ComputeSection, Job } from "./types";

type Scope = "pool" | "all" | "recent";

interface JobCtx {
  now: number;
  readOnly: boolean;
  stopping: string | null;
  copied: string | null;
  stop: (job: Job) => void;
  copy: (id: string, text: string) => void;
}

const JOB_BASE_COLUMNS: ReadonlyArray<Column<Job, JobCtx>> = [
  { head: "Project", width: "w-28", cell: (j) => projectOf(j) },
  {
    head: "Command",
    cell: (j) => (
      <>
        <Clamp mono text={j.command || j.cmd} />
        {j.lastLine || j.reason ? (
          <Tip text={j.lastLine ?? j.reason}>
            <span className="line-clamp-1 break-all text-muted-foreground">
              {j.lastLine ?? j.reason}
            </span>
          </Tip>
        ) : null}
      </>
    ),
  },
  { head: "Machine", num: true, cell: (j) => hostOf(j) },
  {
    head: "Size",
    num: true,
    cell: (j) =>
      [
        j.cores ? `${j.cores}c` : null,
        j.ramGb ? gb(j.ramGb) : j.procMemoryMb ? `${j.procMemoryMb} MB` : null,
        j.liveCpuPct !== null ? `${j.liveCpuPct}% now` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "–",
  },
];

const JOB_COLUMNS_RUNNING: ReadonlyArray<Column<Job, JobCtx>> = [
  ...JOB_BASE_COLUMNS,
  { head: "For", num: true, cell: (j, ctx) => elapsed(j, ctx.now) },
  { head: "Cost", num: true, cell: (j) => j.costLabel ?? "–" },
  {
    head: "",
    num: true,
    cell: (j, ctx) => (
      <span className="flex justify-end gap-1">
        {j.stoppable && !ctx.readOnly ? (
          <TextButton danger disabled={ctx.stopping === j.id} onClick={() => ctx.stop(j)}>
            {ctx.stopping === j.id ? "Stopping" : "Stop"}
          </TextButton>
        ) : null}
        <TextButton onClick={() => ctx.copy(j.id, j.command || j.cmd)}>
          {ctx.copied === j.id ? "Copied" : "Copy"}
        </TextButton>
      </span>
    ),
  },
];

const JOB_COLUMNS_RECENT: ReadonlyArray<Column<Job, JobCtx>> = [
  ...JOB_BASE_COLUMNS,
  { head: "Took", num: true, cell: (j) => ms(j.durationMs) },
  {
    head: "Ended",
    num: true,
    tone: (j) => (failed(j) ? "err" : "none"),
    cell: (j) =>
      `${j.ts ? timeOf(Date.parse(j.ts)) : "–"}${failed(j) ? ` · exit ${j.exitCode}` : ""}`,
  },
  {
    head: "",
    num: true,
    cell: (j, ctx) => (
      <span className="flex justify-end gap-1">
        <TextButton onClick={() => ctx.copy(j.id, j.command || j.cmd)}>
          {ctx.copied === j.id ? "Copied" : "Copy"}
        </TextButton>
      </span>
    ),
  },
];

const failed = (job: Job) =>
  job.exitCode !== null && job.exitCode !== undefined && job.exitCode !== 0;

export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (id: string, text: string) => {
    if (
      await writeTextToClipboard(text).then(
        (ok) => ok,
        () => false,
      )
    )
      setCopied(id);
  };
  return { copied, copy };
}

export function Jobs({
  data,
  host,
  now,
  onChanged,
}: {
  data: ComputeSection;
  /** Only this machine's work. */
  host: string | null;
  now: number;
  onChanged: () => void;
}) {
  const [scope, setScope] = useState<Scope>("pool");
  const [project, setProject] = useState("all");
  const [stopping, setStopping] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  const readOnly = isHubProxied();
  const mine = (job: Job) => host === null || hostOf(job) === host;
  const running = data.running.filter(mine);
  const pool = running.filter(isPoolJob);
  const exits = data.events.filter((e) => e.phase === "exit" && mine(e)).toReversed();
  const base = scope === "recent" ? exits : scope === "pool" ? pool : running;
  const projects = [...new Set(base.map(projectOf))].toSorted();
  const rows = base.filter((j) => project === "all" || projectOf(j) === project);

  const stop = async (job: Job) => {
    setStopping(job.id);
    setProblem(null);
    try {
      await hubPost("/api/compute/stop", { id: job.id, nodeId: job.nodeId, source: job.source });
      onChanged();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Stop failed");
    }
    setStopping(null);
  };

  return (
    <section className="border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <h3 className="text-xs font-semibold">Running and just finished</h3>
        <div className="flex flex-wrap items-center gap-2">
          {problem ? <span className="text-2xs text-destructive">{problem}</span> : null}
          <HubSegmented
            value={scope}
            onChange={(value) => {
              setScope(value);
              setProject("all");
            }}
            options={[
              { value: "pool", label: `Pool (${pool.length})` },
              { value: "all", label: `All (${running.length})` },
              { value: "recent", label: `Finished (${exits.length})` },
            ]}
          />
          {projects.length > 1 ? (
            <HubSegmented
              value={project}
              onChange={setProject}
              options={[
                { value: "all", label: "All projects" },
                ...projects.map((p) => ({ value: p, label: p })),
              ]}
            />
          ) : null}
        </div>
      </div>
      <DataTable
        signal="compute.jobs"
        cap={12}
        rows={rows}
        rowKey={(j) => j.id}
        empty={scope === "recent" ? "Nothing has finished lately." : "Nothing is running."}
        columns={scope === "recent" ? JOB_COLUMNS_RECENT : JOB_COLUMNS_RUNNING}
        context={{
          now,
          readOnly,
          stopping,
          copied,
          stop: (job) => void stop(job),
          copy: (id, text) => void copy(id, text),
        }}
      />
    </section>
  );
}

const LANES = ["Contabo", "dev-box", "Jon's PC", "Colab", "Boat", "GCP"] as const;
const WINDOWS = [5, 15, 60] as const;

export function Timeline({
  data,
  now,
  host,
}: {
  data: ComputeSection;
  now: number;
  host: string | null;
}) {
  const [minutes, setMinutes] = useState<(typeof WINDOWS)[number]>(15);
  const span = minutes * 60_000;
  const from = now - span;
  const bars = [
    ...data.running.filter(isPoolJob).map((j) => ({
      job: j,
      host: hostOf(j),
      start: j.startedAt ? Date.parse(j.startedAt) : now,
      end: now,
      running: true,
    })),
    ...data.events
      .filter((e) => e.phase === "exit" && isPoolJob(e) && e.ts)
      .map((e) => ({
        job: e,
        host: hostOf(e),
        start: Date.parse(e.ts!) - (e.durationMs ?? 0),
        end: Date.parse(e.ts!),
        running: false,
      })),
  ].filter((b) => b.end >= from && Number.isFinite(b.start));
  return (
    <section className="border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <h3 className="text-xs font-semibold">Last {minutes} minutes by machine</h3>
        <HubSegmented
          value={minutes}
          onChange={setMinutes}
          options={WINDOWS.map((value) => ({ value, label: value === 60 ? "1h" : `${value}m` }))}
        />
      </div>
      <div data-signal="compute.timeline" data-filled={bars.length ? "true" : "false"}>
        {LANES.filter((lane) => host === null || lane === host).map((lane) => (
          <div key={lane} className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-2">
            <span className="truncate text-3xs text-muted-foreground">{lane}</span>
            <span className="relative my-px block h-4 overflow-hidden bg-(--viz-fill)">
              {bars
                .filter((b) => b.host === lane)
                .map((b) => {
                  const left = Math.max(0, ((b.start - from) / span) * 100);
                  const width = Math.max(
                    0.6,
                    Math.min(100 - left, ((b.end - Math.max(b.start, from)) / span) * 100),
                  );
                  return (
                    <Tip
                      key={`${b.job.id}${b.end}`}
                      text={`${projectOf(b.job)} · ${b.job.cmd} · ${ms(b.end - b.start)}`}
                    >
                      <span
                        className={cn(
                          "absolute inset-y-0 overflow-hidden border-r border-background px-1 text-3xs leading-4 whitespace-nowrap text-foreground",
                          failed(b.job)
                            ? "bg-destructive/45"
                            : b.running
                              ? "bg-(--viz-1)/55"
                              : "bg-(--viz-1)/25",
                        )}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      >
                        {width > 9 ? `${projectOf(b.job)} ${b.job.cmd}` : ""}
                      </span>
                    </Tip>
                  );
                })}
            </span>
          </div>
        ))}
        <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 text-3xs text-muted-foreground">
          <span />
          <span className="flex justify-between">
            <span>{stampOf(from)}</span>
            <span>now</span>
          </span>
        </div>
      </div>
    </section>
  );
}
