// Under the composer of a new thread: what is running, what is wrong, and the week's numbers for
// every project. One read, saved between visits, not asked for while hidden or switched off.
import "./telemetry/telemetry.css";

import type {
  DashboardSite,
  DashboardThread,
  DashboardWeb,
  DashboardWorker,
  HomeSection,
  PlanLimit,
  ProjectWork,
} from "@t3tools/shared/pageSections";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { useJonLabEnabled } from "../../hooks/useJonLabs";
import { Board, Dot, Figure, Panel } from "./telemetry/bits";
import { INK, Note, Spark, TimeChart } from "./telemetry/charts";
import { bytes, count, dayKey, hourOf, ms, pct, stampOf, sum, usd } from "./telemetry/format";
import type { Tone } from "./telemetry/model";
import { DataTable, Flags, Meter, TextButton, Tip, type Column, type Flag } from "./wall/parts";
import { useOpenThread } from "./wall/useOpenThread";
import { pagePath, usePage } from "./wall/usePage";

type Work = HomeSection["work"];

const WORKING = new Set(["queued", "preparing", "starting", "running"]);
const threadTone = (status: string): Tone =>
  status === "failed" || status === "error" ? "err" : status === "waiting" ? "warn" : "ok";

const THREAD_COLUMNS: ReadonlyArray<Column<DashboardThread>> = [
  {
    head: "Thread",
    cell: (t) => (
      <>
        <span className="line-clamp-1 font-medium">
          <Dot tone={threadTone(t.status)} className="mr-1" />
          {t.title}
        </span>
        <span className="block text-muted-foreground">
          {[t.projectTitle, t.model?.replace(/^claude-|^models\/|-\d{8}$/g, ""), t.branch]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </>
    ),
  },
  {
    head: "State",
    num: true,
    cell: (t) => (WORKING.has(t.status) ? "working" : t.status),
  },
  { head: "Changed", num: true, cell: (t) => stampOf(Date.parse(t.updatedAt)) },
];

const POOL_COLUMNS: ReadonlyArray<Column<PlanLimit>> = [
  {
    head: "Plan",
    cell: (p) => (
      <>
        {p.name}
        {p.problem ? <span className="block text-muted-foreground">{p.problem}</span> : null}
        <Meter
          className="mt-0.5"
          ratio={p.usedPct === null ? null : p.usedPct / 100}
          tone={(p.usedPct ?? 0) >= 90 ? "err" : (p.usedPct ?? 0) >= 70 ? "warn" : "ok"}
        />
      </>
    ),
  },
  {
    head: "Used",
    num: true,
    cell: (p) => (p.usedPct === null ? "–" : `${Math.round(p.usedPct)}%`),
  },
  { head: "An hour", num: true, cell: (p) => (p.burnPctPerH ? `${p.burnPctPerH}%` : "–") },
  { head: "Resets", num: true, cell: (p) => (p.resetsAt ? stampOf(p.resetsAt) : "–") },
];

const STAGE_COLUMNS: ReadonlyArray<Column<Work["stages"][number]>> = [
  {
    head: "Stage",
    cell: (s) => (
      <>
        {s.label}
        <Meter className="mt-0.5" ratio={s.sharePct / 100} />
      </>
    ),
  },
  { head: "Share", num: true, cell: (s) => `${Math.round(s.sharePct)}%` },
  { head: "Time", num: true, cell: (s) => ms(s.totalMs) },
  {
    head: "Wasted",
    num: true,
    tone: (s) => (s.severity === "hot" ? "err" : s.severity === "warn" ? "warn" : "none"),
    cell: (s) => ms(s.wastedMs),
  },
  { head: "Failed", num: true, cell: (s) => `${Math.round(s.failPct)}%` },
  { head: "Calls", num: true, cell: (s) => count(s.count) },
];

const LEAD_COLUMNS: ReadonlyArray<Column<Work["leads"][number]>> = [
  {
    head: "Lead",
    cell: (l) => (
      <Tip text={l.evidence}>
        <span>
          <Dot
            tone={l.severity === "high" ? "err" : l.severity === "medium" ? "warn" : "ok"}
            className="mr-1"
          />
          {l.title}
          <span className="block text-muted-foreground">{l.area}</span>
        </span>
      </Tip>
    ),
  },
  { head: "Lost", num: true, cell: (l) => ms(l.wastedMinutes * 60_000) },
  { head: "Times", num: true, cell: (l) => count(l.occurrences) },
];

const LOOP_COLUMNS: ReadonlyArray<Column<Work["repeatedLoops"][number]>> = [
  {
    head: "Command",
    cell: (l) => (
      <>
        <Tip text={l.command}>
          <span className="line-clamp-1 font-mono break-all">{l.command}</span>
        </Tip>
        <span className="block text-muted-foreground">
          {l.projectTitle} · {l.threadTitle}
        </span>
      </>
    ),
  },
  { head: "Times", num: true, cell: (l) => count(l.count) },
  { head: "Time", num: true, cell: (l) => ms(l.totalMs) },
];

const SITE_COLUMNS: ReadonlyArray<Column<DashboardSite>> = [
  {
    head: "Site",
    cell: (s) => s.domain,
  },
  { head: "Views", num: true, cell: (s) => count(s.pageViews) },
  { head: "Visitors", num: true, cell: (s) => count(s.uniques) },
  { head: "Requests", num: true, cell: (s) => count(s.requests) },
  { head: "Cached", num: true, cell: (s) => pct(s.bytes ? s.cachedBytes / s.bytes : null) },
  {
    head: "Errors",
    num: true,
    tone: (s) => (s.status5xx ? "warn" : "none"),
    cell: (s) => `${count(s.status4xx)} / ${count(s.status5xx)}`,
  },
  {
    head: "Requests a day",
    width: "w-14",
    cell: (s) => <Spark className="h-3" values={s.dailyRequests} />,
  },
];

const WORKER_COLUMNS: ReadonlyArray<Column<DashboardWorker>> = [
  {
    head: "Worker",
    cell: (w) => (
      <>
        {w.name}
        {w.project ? <span className="block text-muted-foreground">{w.project}</span> : null}
      </>
    ),
  },
  { head: "Requests", num: true, cell: (w) => count(w.requests) },
  {
    head: "Errors",
    num: true,
    tone: (w) => (w.errors ? "warn" : "none"),
    cell: (w) => count(w.errors),
  },
  { head: "Typical", num: true, cell: (w) => ms(w.cpuP50Ms) },
  { head: "Slowest 1%", num: true, cell: (w) => ms(w.cpuP99Ms) },
];

const PROJECT_COLUMNS: ReadonlyArray<Column<ProjectWork, string | null>> = [
  {
    head: "Project",
    cell: (p, projectId) => (
      <span className={p.projectId === projectId ? "font-semibold" : undefined}>
        {p.projectTitle}
      </span>
    ),
  },
  { head: "Threads", num: true, cell: (p) => count(p.threads) },
  { head: "Steps", num: true, cell: (p) => count(p.items) },
  { head: "Time", num: true, cell: (p) => ms(p.totalMs) },
  { head: "Lost", num: true, cell: (p) => ms(p.wastedMs) },
  {
    head: "Failed",
    num: true,
    tone: (p) => (p.failPct >= 15 ? "err" : p.failPct >= 8 ? "warn" : "none"),
    cell: (p) => `${Math.round(p.failPct)}%`,
  },
];

export function DashboardPulseStrip({ projectId }: { projectId: string | null }) {
  const enabled = useJonLabEnabled("dashboard-strip");
  return enabled ? <Strip projectId={projectId} /> : null;
}

function Strip({ projectId }: { projectId: string | null }) {
  const { data, notices, checkedAt, now } = usePage<HomeSection>(pagePath("home"));
  if (!data) {
    return (
      <p className="py-2 text-center text-2xs text-muted-foreground">
        {notices[0] ?? "Reading T3's numbers…"}
      </p>
    );
  }
  return (
    <div data-wall data-page="dashboard" className="@container border-t border-border pb-4">
      {notices.map((note) => (
        <p key={note} className="bg-warning-surface px-3 py-1 text-2xs">
          {note}
        </p>
      ))}
      <Figures data={data} />
      <Flags flags={flags(data)} />
      <Links checkedAt={checkedAt} now={now} />
      <Board>
        <Threads threads={data.threads} projectId={projectId} />
        <Limits limits={data.limits} />
        <Burn days={data.history.byDay} />
        <Recent work={data.work} />
        <Stages work={data.work} />
        <Friction work={data.work} />
        <Projects projects={data.work.projects} projectId={projectId} />
        {data.web ? (
          <>
            <Sites sites={data.web.sites} />
            <Edge days={data.web.days} />
            <Workers workers={data.web.workers} />
          </>
        ) : null}
      </Board>
    </div>
  );
}

function flags(data: HomeSection): Flag[] {
  const out: Flag[] = [];
  for (const p of data.limits) {
    const used = p.usedPct ?? 0;
    if (used < 70) continue;
    out.push({
      tone: used >= 90 ? "err" : "warn",
      who: p.name,
      text: `${Math.round(used)}% used${p.resetsAt ? `, resets ${stampOf(p.resetsAt)}` : ""}`,
    });
  }
  if (data.history.problem)
    out.push({ tone: "warn", who: "Token history", text: data.history.problem });
  return out;
}

function Figures({ data }: { data: HomeSection }) {
  const working = data.threads.filter((t) => WORKING.has(t.status)).length;
  const waiting = data.threads.filter((t) => t.status === "waiting").length;
  const t = data.work.totals;
  const days = data.history.byDay;
  const top = data.limits[0];
  return (
    <div
      data-signal="home.figures"
      data-filled="true"
      className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-4 @3xl:grid-cols-7"
    >
      <Figure label="Threads working" value={count(working)} sub={`${waiting} waiting on you`} />
      <Figure label="Projects" value={count(data.work.projects.length)} sub="worked on in 3d" />
      <Figure
        label="Agent steps, 3d"
        value={count(t.commands + t.toolCalls + t.fileChanges)}
        sub={`${count(data.work.threadsScanned)} threads read`}
      />
      <Figure
        label="Commands failing, 3d"
        value={pct(t.commands ? t.failedCommands / t.commands : null)}
        sub={`${count(t.failedCommands)} of ${count(t.commands)}`}
      />
      <Figure label="Lost to retries, 3d" value={ms(data.work.retryWasteMs)} />
      <Figure
        label="Tokens, 30d"
        value={days.length ? count(sum(days.map((d) => d.totalTokens))) : "–"}
      />
      <Figure
        label="At list price, 30d"
        value={days.length ? usd(sum(days.map((d) => d.costUsd))) : "–"}
      />
      <Figure
        label="Fullest plan"
        value={!top || top.usedPct === null ? "–" : `${Math.round(top.usedPct)}%`}
        sub={top?.name}
        tone={(top?.usedPct ?? 0) >= 90 ? "err" : (top?.usedPct ?? 0) >= 70 ? "warn" : "ok"}
      />
      {data.web ? <WebFigures web={data.web} /> : null}
    </div>
  );
}

function WebFigures({ web }: { web: DashboardWeb }) {
  const total = (key: "requests" | "pageViews" | "uniques" | "bytes" | "status5xx") =>
    sum(web.sites.map((s) => s[key]));
  return (
    <>
      <Figure label="Page views, 7d" value={count(total("pageViews"))} />
      <Figure label="Visitors, 7d" value={count(total("uniques"))} />
      <Figure label="Requests, 7d" value={count(total("requests"))} sub={bytes(total("bytes"))} />
      <Figure
        label="Server errors, 7d"
        value={count(total("status5xx"))}
        sub={`${count(sum(web.sites.map((s) => s.status4xx)))} client errors`}
        tone={total("status5xx") ? "warn" : "ok"}
      />
      <Figure
        label="Worker requests, 7d"
        value={count(sum(web.workers.map((w) => w.requests)))}
        sub={`${count(sum(web.workers.map((w) => w.errors)))} errors, ${web.workers.length} workers`}
      />
      <Figure
        label="Threats blocked, 7d"
        value={count(sum(web.sites.map((s) => s.threats)))}
        sub={`${web.sites.length} sites`}
      />
    </>
  );
}

function Links({ checkedAt, now }: { checkedAt: number; now: number }) {
  const navigate = useNavigate();
  const telemetry = useJonLabEnabled("telemetry-page");
  const tokens = useJonLabEnabled("token-control-page");
  const compute = useJonLabEnabled("compute-page");
  const design = useJonLabEnabled("design-page");
  const links = [
    ["Telemetry & Analytics", "/telemetry", telemetry],
    ["Token Control", "/token-control", tokens],
    ["Compute", "/compute", compute],
    ["Design", "/design", design],
  ] as const;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 pt-1.5">
      {links.map(([label, to, on]) =>
        on ? (
          <TextButton key={to} onClick={() => void navigate({ to })}>
            {label}
          </TextButton>
        ) : null,
      )}
      <span className="ml-auto text-3xs text-muted-foreground">
        checked {stampOf(checkedAt || now)}
      </span>
    </div>
  );
}

function Threads({
  threads,
  projectId,
}: {
  threads: ReadonlyArray<DashboardThread>;
  projectId: string | null;
}) {
  const open = useOpenThread();
  const [filter, setFilter] = useState<"all" | "working" | "project">("all");
  const shown = filter === "project" && !projectId ? "all" : filter;
  const live = (t: DashboardThread) => WORKING.has(t.status) || t.status === "waiting";
  const rows = threads
    .filter((t) =>
      shown === "working" ? live(t) : shown === "project" ? t.projectId === projectId : true,
    )
    .toSorted(
      (a, b) => Number(live(b)) - Number(live(a)) || b.updatedAt.localeCompare(a.updatedAt),
    );
  return (
    <Panel
      title="Threads"
      right={
        <span className="flex gap-1">
          <TextButton active={shown === "all"} onClick={() => setFilter("all")}>
            All
          </TextButton>
          <TextButton active={shown === "working"} onClick={() => setFilter("working")}>
            Working {threads.filter(live).length}
          </TextButton>
          {projectId ? (
            <TextButton active={shown === "project"} onClick={() => setFilter("project")}>
              This project
            </TextButton>
          ) : null}
        </span>
      }
    >
      <DataTable
        signal="home.threads"
        rows={rows}
        rowKey={(t) => t.id}
        cap={12}
        onRow={(t) => open(t.id)}
        empty={shown === "working" ? "Nothing is running." : "No threads yet."}
        columns={THREAD_COLUMNS}
      />
    </Panel>
  );
}

function Limits({ limits }: { limits: HomeSection["limits"] }) {
  return (
    <Panel title="Plan limits">
      <DataTable
        signal="home.pools"
        rows={limits}
        rowKey={(p) => p.id}
        cap={12}
        empty="No provider is switched on."
        columns={POOL_COLUMNS}
      />
    </Panel>
  );
}

function Burn({ days }: { days: HomeSection["history"]["byDay"] }) {
  const times = days.map((d) => Date.parse(`${d.day}T12:00:00Z`));
  const label = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  return (
    <Panel title="Tokens per day, 30d">
      <TimeChart
        signal="home.tokens"
        className="h-24"
        times={times}
        timeLabel={label}
        bars={[
          { label: "read from cache", color: INK.quiet, values: days.map((d) => d.cachedTokens) },
          { label: "new input", color: INK.one, values: days.map((d) => d.inputTokens) },
          { label: "written", color: INK.two, values: days.map((d) => d.outputTokens) },
        ]}
      />
      <Note>Dollars at list price per day</Note>
      <TimeChart
        signal="home.cost"
        className="h-20"
        times={times}
        timeLabel={label}
        format={usd}
        bars={[{ label: "dollars", color: INK.three, values: days.map((d) => d.costUsd) }]}
      />
    </Panel>
  );
}

function Recent({ work }: { work: Work }) {
  const points = work.timeline;
  const times = points.map((p) => Date.parse(p.bucket));
  const label = (at: number) => (Number.isFinite(at) ? hourOf(at) : "");
  return (
    <Panel title="Agent activity, 3d">
      <TimeChart
        signal="home.activity"
        className="h-24"
        times={times}
        timeLabel={label}
        bars={[
          { label: "commands", color: INK.one, values: points.map((p) => p.commands) },
          { label: "tool calls", color: INK.two, values: points.map((p) => p.toolCalls) },
          { label: "thoughts", color: INK.quiet, values: points.map((p) => p.thoughts) },
        ]}
      />
      <Note>Commands that failed</Note>
      <TimeChart
        signal="home.failed"
        className="h-20"
        times={times}
        timeLabel={label}
        bars={[{ label: "failed", color: INK.err, values: points.map((p) => p.failedCommands) }]}
      />
    </Panel>
  );
}

function Stages({ work }: { work: Work }) {
  return (
    <Panel title="Where agent time goes, 3d">
      <DataTable
        signal="home.stages"
        rows={work.stages.toSorted((a, b) => b.totalMs - a.totalMs)}
        rowKey={(s) => s.id}
        columns={STAGE_COLUMNS}
      />
    </Panel>
  );
}

function Friction({ work }: { work: Work }) {
  const open = useOpenThread();
  return (
    <>
      <Panel title="What is slowing agents, 3d">
        <DataTable
          signal="home.leads"
          rows={work.leads}
          rowKey={(l) => l.id}
          cap={6}
          onRow={(l) => open(l.sampleThreadIds[0])}
          empty="Nothing stood out."
          columns={LEAD_COLUMNS}
        />
      </Panel>
      <Panel title="Commands run over and over, 3d">
        <DataTable
          signal="home.loops"
          rows={work.repeatedLoops}
          rowKey={(l) => `${l.threadId}${l.command}`}
          cap={6}
          onRow={(l) => open(l.threadId)}
          empty="No command was repeated enough to matter."
          columns={LOOP_COLUMNS}
        />
      </Panel>
    </>
  );
}

function Sites({ sites }: { sites: ReadonlyArray<DashboardSite> }) {
  const navigate = useNavigate();
  const telemetry = useJonLabEnabled("telemetry-page");
  return (
    <Panel title="Sites, 7d">
      <DataTable
        signal="home.sites"
        rows={sites.toSorted((a, b) => b.requests - a.requests)}
        rowKey={(s) => s.domain}
        onRow={telemetry ? () => void navigate({ to: "/telemetry" }) : undefined}
        empty="No sites read yet."
        columns={SITE_COLUMNS}
      />
    </Panel>
  );
}

function Edge({ days }: { days: DashboardWeb["days"] }) {
  const times = days.map((d) => Date.parse(`${d.date}T12:00:00Z`));
  const label = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  return (
    <Panel title="All sites per day" right={`${count(sum(days.map((d) => d.pageViews)))} views`}>
      <Note>Requests</Note>
      <TimeChart
        signal="home.requests"
        className="h-20"
        times={times}
        timeLabel={label}
        bars={[{ label: "requests", color: INK.one, values: days.map((d) => d.requests) }]}
      />
      <Note>Page views and visitors</Note>
      <TimeChart
        signal="home.views"
        className="h-20"
        times={times}
        timeLabel={label}
        lines={[
          { label: "views", color: INK.one, values: days.map((d) => d.pageViews) },
          { label: "visitors", color: INK.two, values: days.map((d) => d.uniques) },
        ]}
      />
    </Panel>
  );
}

function Workers({ workers }: { workers: ReadonlyArray<DashboardWorker> }) {
  return (
    <Panel title="Workers, 7d">
      <DataTable
        signal="home.workers"
        rows={workers.toSorted((a, b) => b.requests - a.requests)}
        rowKey={(w) => w.name}
        cap={8}
        empty="No workers read yet."
        columns={WORKER_COLUMNS}
      />
    </Panel>
  );
}

function Projects({
  projects,
  projectId,
}: {
  projects: Work["projects"];
  projectId: string | null;
}) {
  return (
    <Panel title="Projects, 3d" right="most agent time first">
      <DataTable
        signal="home.projects"
        rows={projects}
        rowKey={(p) => p.projectId ?? p.projectTitle}
        cap={12}
        empty="No agent worked in the last 3 days."
        columns={PROJECT_COLUMNS}
        context={projectId}
      />
    </Panel>
  );
}
