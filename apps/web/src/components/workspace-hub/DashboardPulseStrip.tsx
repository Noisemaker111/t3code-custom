// Under the composer of a new thread: what is running, what is wrong, and the week's numbers for
// every project. One read, saved between visits, not asked for while hidden or switched off.
import "./telemetry/telemetry.css";

import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { useJonLabEnabled } from "../../hooks/useJonLabs";
import type {
  CloudflareSiteSummary,
  CloudflareSitesResponse,
  CloudflareWorkerStat,
  CloudflareWorkersResponse,
  InsightsReport,
  ProjectSourceAudit,
  ProjectsAuditResponse,
  SpendResponse,
  TokenHistoryResponse,
} from "./hubApi";
import { Board, Dot, Figure, Panel } from "./telemetry/bits";
import { INK, Note, Spark, TimeChart } from "./telemetry/charts";
import { bytes, count, dayKey, hourOf, ms, pct, stampOf, sum, usd } from "./telemetry/format";
import type { Tone } from "./telemetry/model";
import type { Pool } from "./token/types";
import { DataTable, Flags, Meter, TextButton, type Flag } from "./wall/parts";
import { useOpenThread } from "./wall/useOpenThread";
import { usePage } from "./wall/usePage";

interface Thread {
  id: string;
  projectId: string | null;
  projectTitle: string;
  title: string;
  provider: string | null;
  model: string | null;
  status: string;
  branch: string | null;
  updatedAt: string;
}

type Site = Omit<CloudflareSiteSummary, "daily" | "zoneId"> & {
  daily: number[];
  dailyRequests: number[];
};

type Insights = Pick<
  InsightsReport,
  "totals" | "threadsScanned" | "timeline" | "leads" | "repeatedLoops"
> & {
  retryWasteMs: number;
  retryWastePct: number;
  assemblyLine?: InsightsReport["assemblyLine"];
};

interface HomeSection {
  sites: Site[];
  siteTotals: CloudflareSitesResponse["totals"] | null;
  siteDays: CloudflareSitesResponse["dailyCombined"];
  workers: CloudflareWorkerStat[];
  workerTotals: CloudflareWorkersResponse["totals"] | null;
  anomalies: NonNullable<NonNullable<SpendResponse["data"]>["anomalies"]>;
  errors: string[];
  quotas: { ok: boolean; error: string | null; pools: Pool[] };
  days: TokenHistoryResponse["byDay"];
  insights: Insights | null;
  audit: Pick<ProjectsAuditResponse, "summary" | "projects"> | null;
  threads: Thread[];
}

const WORKING = new Set(["queued", "preparing", "starting", "running"]);
const threadTone = (status: string): Tone =>
  status === "failed" || status === "error" ? "err" : status === "waiting" ? "warn" : "ok";

export function DashboardPulseStrip({ projectId }: { projectId: string | null }) {
  const enabled = useJonLabEnabled("dashboard-strip");
  return enabled ? <Strip projectId={projectId} /> : null;
}

function Strip({ projectId }: { projectId: string | null }) {
  const { data, notices, checkedAt, now } = usePage<HomeSection>("/api/page/home");
  if (!data) {
    return (
      <p className="py-2 text-center text-2xs text-muted-foreground">
        {notices[0] ?? "Reading this computer's numbers…"}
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
        <Pools quotas={data.quotas} />
        <Burn days={data.days} />
        <Recent insights={data.insights} />
        <Stages insights={data.insights} />
        <Friction insights={data.insights} />
        <Sites sites={data.sites} />
        <Edge days={data.siteDays} totals={data.siteTotals} />
        <Workers workers={data.workers} />
        <Projects audit={data.audit} projectId={projectId} />
      </Board>
    </div>
  );
}

function flags(data: HomeSection): Flag[] {
  const out: Flag[] = [];
  for (const a of data.anomalies) {
    out.push({
      tone: a.severity === "low" ? "warn" : "err",
      who: a.service,
      text: a.message,
    });
  }
  for (const p of data.quotas.pools) {
    const used = p.usedPct ?? 0;
    if (used < 70) continue;
    out.push({
      tone: used >= 90 ? "err" : "warn",
      who: p.name,
      text: `${Math.round(used)}% used${p.resetsAt ? `, resets ${stampOf(p.resetsAt)}` : ""}`,
    });
  }
  if (data.quotas.error)
    out.push({ tone: "warn", who: "Plan limits", text: data.quotas.error });
  for (const error of data.errors) out.push({ tone: "warn", who: "Not read", text: error });
  return out;
}

function Figures({ data }: { data: HomeSection }) {
  const working = data.threads.filter((t) => WORKING.has(t.status)).length;
  const waiting = data.threads.filter((t) => t.status === "waiting").length;
  const t = data.insights?.totals;
  const last30 = data.days.slice(-30);
  const sites = data.siteTotals;
  const workers = data.workerTotals;
  const top = data.quotas.pools.reduce<Pool | null>(
    (best, p) => ((p.usedPct ?? -1) > (best?.usedPct ?? -1) ? p : best),
    null,
  );
  return (
    <div
      data-signal="home.figures"
      data-filled="true"
      className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-4 @3xl:grid-cols-7"
    >
      <Figure label="Threads working" value={count(working)} sub={`${waiting} waiting on you`} />
      <Figure
        label="Projects"
        value={count(data.audit?.summary.totalProjects)}
        sub={data.audit ? `${data.audit.summary.analyticsConnected} with analytics` : undefined}
      />
      <Figure
        label="Agent steps, 3d"
        value={count(t ? t.commands + t.toolCalls + t.fileChanges : null)}
        sub={data.insights ? `${count(data.insights.threadsScanned)} threads read` : undefined}
      />
      <Figure
        label="Commands failing, 3d"
        value={pct(t && t.commands ? t.failedCommands / t.commands : null)}
        sub={t ? `${count(t.failedCommands)} of ${count(t.commands)}` : undefined}
      />
      <Figure label="Lost to retries, 3d" value={ms(data.insights?.retryWasteMs)} />
      <Figure
        label="Tokens, 30d"
        value={last30.length ? count(sum(last30.map((d) => d.totalTokens))) : "–"}
      />
      <Figure
        label="At list price, 30d"
        value={last30.length ? usd(sum(last30.map((d) => d.costUsd))) : "–"}
      />
      <Figure label="Page views, 7d" value={count(sites?.pageViews)} />
      <Figure label="Visitors, 7d" value={count(sites?.uniques)} />
      <Figure
        label="Requests, 7d"
        value={count(sites?.requests)}
        sub={sites ? bytes(sites.bytes) : undefined}
      />
      <Figure
        label="Server errors, 7d"
        value={count(sites?.status5xx)}
        sub={sites ? `${count(sites.status4xx)} client errors` : undefined}
        tone={sites?.status5xx ? "warn" : "ok"}
      />
      <Figure
        label="Worker requests, 7d"
        value={count(workers?.requests7d)}
        sub={workers ? `${count(workers.errors7d)} errors, ${workers.workers} workers` : undefined}
      />
      <Figure
        label="Threats blocked, 7d"
        value={count(sites?.threats)}
        sub={`${data.sites.length} sites`}
      />
      <Figure
        label="Fullest plan"
        value={top?.usedPct === null || !top ? "–" : `${Math.round(top.usedPct)}%`}
        sub={top?.name}
        tone={(top?.usedPct ?? 0) >= 90 ? "err" : (top?.usedPct ?? 0) >= 70 ? "warn" : "ok"}
      />
    </div>
  );
}

function Links({ checkedAt, now }: { checkedAt: number; now: number }) {
  const navigate = useNavigate();
  const ettin = useJonLabEnabled("ettin-page");
  const telemetry = useJonLabEnabled("telemetry-page");
  const tokens = useJonLabEnabled("token-control-page");
  const compute = useJonLabEnabled("compute-page");
  const design = useJonLabEnabled("design-page");
  const links = [
    ["Ettin", "/ettin", ettin],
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

function Threads({ threads, projectId }: { threads: Thread[]; projectId: string | null }) {
  const open = useOpenThread();
  const [filter, setFilter] = useState<"all" | "working" | "project">("all");
  const shown = filter === "project" && !projectId ? "all" : filter;
  const live = (t: Thread) => WORKING.has(t.status) || t.status === "waiting";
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
        columns={[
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
        ]}
      />
    </Panel>
  );
}

function Pools({ quotas }: { quotas: HomeSection["quotas"] }) {
  const pools = quotas.pools.toSorted((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1));
  return (
    <Panel title="Plan limits">
      <DataTable
        signal="home.pools"
        rows={pools}
        rowKey={(p) => p.id}
        cap={12}
        empty="No plan limits read."
        columns={[
          {
            head: "Plan",
            cell: (p) => (
              <>
                {p.name}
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
          { head: "Tokens, 1h", num: true, cell: (p) => count(p.tokens1h) },
          { head: "Resets", num: true, cell: (p) => (p.resetsAt ? stampOf(p.resetsAt) : "–") },
        ]}
      />
    </Panel>
  );
}

function Burn({ days }: { days: HomeSection["days"] }) {
  const last = days.slice(-30);
  const times = last.map((d) => Date.parse(`${d.day}T12:00:00Z`));
  const label = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  return (
    <Panel title="Tokens per day, 30d">
      <TimeChart
        signal="home.tokens"
        className="h-24"
        times={times}
        timeLabel={label}
        bars={[
          { label: "read from cache", color: INK.quiet, values: last.map((d) => d.cachedTokens) },
          { label: "new input", color: INK.one, values: last.map((d) => d.inputTokens) },
          { label: "written", color: INK.two, values: last.map((d) => d.outputTokens) },
        ]}
      />
      <Note>Dollars at list price per day</Note>
      <TimeChart
        signal="home.cost"
        className="h-20"
        times={times}
        timeLabel={label}
        format={usd}
        bars={[{ label: "dollars", color: INK.three, values: last.map((d) => d.costUsd) }]}
      />
    </Panel>
  );
}

function Recent({ insights }: { insights: Insights | null }) {
  const points = insights?.timeline ?? [];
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

function Stages({ insights }: { insights: Insights | null }) {
  return (
    <Panel title="Where agent time goes, 3d">
      <DataTable
        signal="home.stages"
        rows={(insights?.assemblyLine ?? []).toSorted((a, b) => b.totalMs - a.totalMs)}
        rowKey={(s) => s.id}
        columns={[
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
        ]}
      />
    </Panel>
  );
}

function Friction({ insights }: { insights: Insights | null }) {
  const open = useOpenThread();
  return (
    <>
      <Panel title="What is slowing agents, 3d">
        <DataTable
          signal="home.leads"
          rows={insights?.leads ?? []}
          rowKey={(l) => l.id}
          cap={6}
          onRow={(l) => open(l.sampleThreadIds[0])}
          empty="Nothing stood out."
          columns={[
            {
              head: "Lead",
              cell: (l) => (
                <span title={l.evidence}>
                  <Dot
                    tone={l.severity === "high" ? "err" : l.severity === "medium" ? "warn" : "ok"}
                    className="mr-1"
                  />
                  {l.title}
                  <span className="block text-muted-foreground">{l.area}</span>
                </span>
              ),
            },
            { head: "Lost", num: true, cell: (l) => ms(l.wastedMinutes * 60_000) },
            { head: "Times", num: true, cell: (l) => count(l.occurrences) },
          ]}
        />
      </Panel>
      <Panel title="Commands run over and over, 3d">
        <DataTable
          signal="home.loops"
          rows={insights?.repeatedLoops ?? []}
          rowKey={(l) => `${l.threadId}${l.command}`}
          cap={6}
          onRow={(l) => open(l.threadId)}
          empty="No command was repeated enough to matter."
          columns={[
            {
              head: "Command",
              cell: (l) => (
                <>
                  <span className="line-clamp-1 font-mono break-all" title={l.command}>
                    {l.command}
                  </span>
                  <span className="block text-muted-foreground">
                    {l.projectTitle} · {l.threadTitle}
                  </span>
                </>
              ),
            },
            { head: "Times", num: true, cell: (l) => count(l.count) },
            { head: "Time", num: true, cell: (l) => ms(l.totalMs) },
          ]}
        />
      </Panel>
    </>
  );
}

function Sites({ sites }: { sites: Site[] }) {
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
        columns={[
          {
            head: "Site",
            cell: (s) => (
              <>
                {s.domain}
                {s.status !== "active" ? (
                  <span className="block text-(--warn-text)">{s.status}</span>
                ) : null}
              </>
            ),
          },
          { head: "Views", num: true, cell: (s) => count(s.pageViews) },
          { head: "Visitors", num: true, cell: (s) => count(s.uniques) },
          { head: "Requests", num: true, cell: (s) => count(s.requests) },
          { head: "Cached", num: true, cell: (s) => pct(s.cacheRatio) },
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
        ]}
      />
    </Panel>
  );
}

function Edge({
  days,
  totals,
}: {
  days: HomeSection["siteDays"];
  totals: HomeSection["siteTotals"];
}) {
  const times = days.map((d) => Date.parse(`${d.date}T12:00:00Z`));
  const label = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  return (
    <Panel title="All sites per day" right={totals ? `${count(totals.pageViews)} views` : undefined}>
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

function Workers({ workers }: { workers: CloudflareWorkerStat[] }) {
  return (
    <Panel title="Workers, 7d">
      <DataTable
        signal="home.workers"
        rows={workers.toSorted((a, b) => b.requests7d - a.requests7d)}
        rowKey={(w) => w.scriptName}
        cap={8}
        empty="No workers read yet."
        columns={[
          {
            head: "Worker",
            cell: (w) => (
              <>
                {w.scriptName}
                {w.projectTitle ? (
                  <span className="block text-muted-foreground">{w.projectTitle}</span>
                ) : null}
              </>
            ),
          },
          { head: "Requests", num: true, cell: (w) => count(w.requests7d) },
          {
            head: "Errors",
            num: true,
            tone: (w) => (w.errors7d ? "warn" : "none"),
            cell: (w) => count(w.errors7d),
          },
          { head: "Typical", num: true, cell: (w) => ms(w.cpuP50Ms) },
          { head: "Slowest 1%", num: true, cell: (w) => ms(w.cpuP99Ms) },
        ]}
      />
    </Panel>
  );
}

function Projects({
  audit,
  projectId,
}: {
  audit: HomeSection["audit"];
  projectId: string | null;
}) {
  const navigate = useNavigate();
  const telemetry = useJonLabEnabled("telemetry-page");
  const projects = audit?.projects.toSorted((a, b) => a.rank - b.rank) ?? [];
  const sources = (p: ProjectSourceAudit) =>
    [
      p.cloudflare.connected ? "Cloudflare" : null,
      p.analytics.connected ? p.analytics.provider : null,
      p.logging.cloudflareObservability || p.logging.level === "structured" ? "logs" : null,
    ]
      .filter(Boolean)
      .join(", ");
  return (
    <Panel
      title="Projects"
      right={
        audit
          ? `${audit.summary.cloudflareConnected} Cloudflare · ${audit.summary.databuddyConnected} Databuddy · ${audit.summary.structuredLoggingCount} logging`
          : undefined
      }
    >
      <DataTable
        signal="home.projects"
        rows={projects}
        rowKey={(p) => p.slug}
        onRow={telemetry ? () => void navigate({ to: "/telemetry" }) : undefined}
        empty="Projects have not been read yet."
        columns={[
          {
            head: "Project",
            cell: (p) => (
              <>
                <span className={p.projectId === projectId ? "font-semibold" : undefined}>
                  {p.rank}. {p.title}
                </span>
                <span className="block text-muted-foreground">
                  {[p.framework || p.kind, p.domains[0]].filter(Boolean).join(" · ")}
                </span>
              </>
            ),
          },
          {
            head: "Threads",
            num: true,
            cell: (p) =>
              p.activeThreads ? `${p.activeThreads} of ${p.recentThreads}` : p.recentThreads,
          },
          { head: "Views", num: true, cell: (p) => count(p.cloudflare.pageViews7d || null) },
          {
            head: "Requests",
            num: true,
            cell: (p) =>
              count(p.cloudflare.workerInvocations7d || p.cloudflare.requests7d || null),
          },
          {
            head: "Watched by",
            num: true,
            tone: (p) => (sources(p) ? "none" : "warn"),
            cell: (p) => sources(p) || "needs setup",
          },
        ]}
      />
    </Panel>
  );
}
