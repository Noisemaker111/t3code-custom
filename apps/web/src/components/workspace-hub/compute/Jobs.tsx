// What is running and what just ran: a table with stop and copy, and each machine's last minutes.
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { copyTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { hubPost, isHubProxied } from "../hubApi";
import { ms, stampOf, timeOf } from "../telemetry/format";
import { HubSegmented } from "../ui";
import { Clamp, DataTable, TextButton } from "../wall/parts";
import { elapsed, gb, hostOf, isPoolJob, projectOf } from "./model";
import type { ComputeSection, Job } from "./types";

type Scope = "pool" | "all" | "recent";

const failed = (job: Job) => job.exitCode !== null && job.exitCode !== undefined && job.exitCode !== 0;

export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (id: string, text: string) => {
    if (await copyTextToClipboard(text)) setCopied(id);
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
        columns={[
          { head: "Project", width: "w-28", cell: (j) => projectOf(j) },
          {
            head: "Command",
            cell: (j) => (
              <>
                <Clamp mono text={j.command || j.cmd} />
                {j.lastLine || j.reason ? (
                  <span className="line-clamp-1 break-all text-muted-foreground" title={j.lastLine ?? j.reason}>
                    {j.lastLine ?? j.reason}
                  </span>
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
          {
            head: scope === "recent" ? "Took" : "For",
            num: true,
            cell: (j) => (scope === "recent" ? ms(j.durationMs) : elapsed(j, now)),
          },
          scope === "recent"
            ? {
                head: "Ended",
                num: true,
                tone: (j: Job) => (failed(j) ? ("err" as const) : ("none" as const)),
                cell: (j: Job) =>
                  `${j.ts ? timeOf(Date.parse(j.ts)) : "–"}${failed(j) ? ` · exit ${j.exitCode}` : ""}`,
              }
            : { head: "Cost", num: true, cell: (j: Job) => j.costLabel ?? "–" },
          {
            head: "",
            num: true,
            cell: (j) => (
              <span className="flex justify-end gap-1">
                {j.stoppable && scope !== "recent" && !readOnly ? (
                  <TextButton danger disabled={stopping === j.id} onClick={() => void stop(j)}>
                    {stopping === j.id ? "Stopping" : "Stop"}
                  </TextButton>
                ) : null}
                <TextButton onClick={() => void copy(j.id, j.command || j.cmd)}>
                  {copied === j.id ? "Copied" : "Copy"}
                </TextButton>
              </span>
            ),
          },
        ]}
      />
    </section>
  );
}

const LANES = ["Contabo", "dev-box", "Jon's PC", "Colab", "Boat", "GCP"] as const;
const WINDOWS = [5, 15, 60] as const;

export function Timeline({ data, now, host }: { data: ComputeSection; now: number; host: string | null }) {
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
                  const width = Math.max(0.6, Math.min(100 - left, ((b.end - Math.max(b.start, from)) / span) * 100));
                  return (
                    <span
                      key={`${b.job.id}${b.end}`}
                      title={`${projectOf(b.job)} · ${b.job.cmd} · ${ms(b.end - b.start)}`}
                      className={cn(
                        "absolute inset-y-0 overflow-hidden border-r border-background px-1 text-3xs leading-4 whitespace-nowrap text-foreground",
                        failed(b.job) ? "bg-destructive/45" : b.running ? "bg-(--viz-1)/55" : "bg-(--viz-1)/25",
                      )}
                      style={{ left: `${left}%`, width: `${width}%` }}
                    >
                      {width > 9 ? `${projectOf(b.job)} ${b.job.cmd}` : ""}
                    </span>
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
