// The Token Control wall: limits, what was burned and what agents did with it, all on screen at once.
import type { TokenSection, UsageModel, WorkReport } from "@t3tools/shared/pageSections";
import { useDeferredValue } from "react";

import { Board, Figure, Panel } from "../telemetry/bits";
import { INK, Legend, Note, TimeChart } from "../telemetry/charts";
import { count, dayKey, ms, pct, stampOf, sum } from "../telemetry/format";
import { Clamp, DataTable, Flags, Tip, type Column, type Flag } from "../wall/parts";
import { useOpenThread } from "../wall/useOpenThread";
import { money, window as windowOf, type Limit } from "./model";
import { Traces } from "./Traces";

const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : pct(v / 100);
const PROVIDERS = [
  ["claude", INK.one],
  ["codex", INK.two],
  ["antigravity", INK.three],
  ["opencode", INK.quiet],
] as const;
const words = (id: string) => id.replaceAll("_", " ");

type Counted = { -readonly [K in keyof UsageModel]: UsageModel[K] };

/** The same model sold by two providers is one line. */
function byName(rows: ReadonlyArray<UsageModel>) {
  const out = new Map<string, NamedModel>();
  for (const row of rows) {
    const key = row.model.toLowerCase();
    const known = out.get(key);
    if (!known) out.set(key, { ...row, providers: [row.provider] });
    else {
      known.providers.push(row.provider);
      known.totalTokens += row.totalTokens;
      known.inputTokens += row.inputTokens;
      known.cachedTokens += row.cachedTokens;
      known.outputTokens += row.outputTokens;
      known.reasoningTokens += row.reasoningTokens;
      known.costUsd += row.costUsd;
    }
  }
  return [...out.values()].toSorted((a, b) => b.totalTokens - a.totalTokens);
}

type NamedModel = Counted & { providers: string[] };
type ThoughtRow = { id: string; count: number; pct: number; totalMs: number };
const POOL_COLUMNS: ReadonlyArray<Column<Limit>> = [
  { head: "Plan", cell: (l) => l.name },
  { head: "Used", num: true, tone: (l) => l.tone, cell: (l) => percent(l.plan.usedPct) },
  { head: "An hour", num: true, cell: (l) => percent(l.plan.burnPctPerH) },
  { head: "Resets", num: true, cell: (l) => (l.plan.resetsAt ? stampOf(l.plan.resetsAt) : "–") },
  {
    head: "Runs out",
    num: true,
    cell: (l) => (l.plan.runsOutAt ? stampOf(l.plan.runsOutAt) : "–"),
  },
];

const MODEL_COLUMNS: ReadonlyArray<Column<NamedModel>> = [
  {
    head: "Model",
    cell: (m) => (
      <Tip text={m.providers.join(", ")}>
        <span>{m.model}</span>
      </Tip>
    ),
  },
  { head: "Total", num: true, cell: (m) => count(m.totalTokens) },
  {
    head: "Cache",
    num: true,
    cell: (m) => pct(m.cachedTokens / Math.max(1, m.cachedTokens + m.inputTokens)),
  },
  { head: "Out", num: true, cell: (m) => count(m.outputTokens) },
  { head: "Think", num: true, cell: (m) => count(m.reasoningTokens) },
  { head: "Price", num: true, cell: (m) => money(m.costUsd) },
];

const RUN_COLUMNS: ReadonlyArray<Column<WorkReport["slowestItems"][number]>> = [
  {
    head: "Project · command",
    cell: (r) => <Clamp mono text={`${r.projectTitle} · ${r.input ?? r.toolName ?? r.type}`} />,
  },
  { head: "Took", num: true, cell: (r) => ms(r.durationMs) },
];

const PROJECT_BUDGET_COLUMNS: ReadonlyArray<Column<WorkReport["projects"][number]>> = [
  { head: "Project", cell: (p) => p.projectTitle },
  { head: "Threads", num: true, cell: (p) => count(p.threads) },
  { head: "Steps", num: true, cell: (p) => count(p.items) },
  { head: "Time", num: true, cell: (p) => ms(p.totalMs) },
  { head: "Lost", num: true, cell: (p) => ms(p.wastedMs) },
  {
    head: "Fail",
    num: true,
    tone: (p) => (p.failPct >= 15 ? "err" : p.failPct >= 8 ? "warn" : "none"),
    cell: (p) => percent(p.failPct),
  },
  { head: "Loops", num: true, cell: (p) => count(p.loops) },
  {
    head: "Share",
    num: true,
    tone: (p) => (p.status === "hot" ? "err" : p.status === "watch" ? "warn" : "ok"),
    cell: (p) => percent(p.sharePct),
  },
];

const STAGE_COLUMNS: ReadonlyArray<Column<WorkReport["stages"][number]>> = [
  {
    head: "Stage",
    cell: (s) => (
      <>
        {s.label}
        <span className="block text-muted-foreground">
          {[s.topProject, s.topTool].filter(Boolean).join(" · ")}
        </span>
      </>
    ),
  },
  { head: "Steps", num: true, cell: (s) => count(s.count) },
  { head: "Time", num: true, cell: (s) => ms(s.totalMs) },
  { head: "Share", num: true, cell: (s) => percent(s.sharePct) },
  { head: "p50", num: true, cell: (s) => ms(s.p50Ms) },
  { head: "p95", num: true, cell: (s) => ms(s.p95Ms) },
  {
    head: "Fail",
    num: true,
    tone: (s) => (s.severity === "hot" ? "err" : s.severity === "warn" ? "warn" : "none"),
    cell: (s) => `${count(s.failCount)} · ${percent(s.failPct)}`,
  },
  { head: "Lost", num: true, cell: (s) => ms(s.wastedMs) },
];

const TOOL_COLUMNS: ReadonlyArray<Column<WorkReport["toolStats"][number]>> = [
  { head: "Command or tool", cell: (t) => <Clamp mono text={t.name} /> },
  { head: "Calls", num: true, cell: (t) => count(t.count) },
  {
    head: "Fail",
    num: true,
    tone: (t) => (t.failedCount / Math.max(1, t.count) >= 0.15 ? "err" : "none"),
    cell: (t) => pct(t.failedCount / Math.max(1, t.count)),
  },
  { head: "p50", num: true, cell: (t) => ms(t.medianMs) },
  { head: "p95", num: true, cell: (t) => ms(t.p95Ms) },
  { head: "max", num: true, cell: (t) => ms(t.maxMs) },
  { head: "Total", num: true, cell: (t) => ms(t.totalMs) },
];

const LEAD_COLUMNS: ReadonlyArray<Column<WorkReport["leads"][number]>> = [
  {
    head: "Pattern",
    cell: (l) => (
      <>
        <span className="font-semibold">{l.title}</span>
        <span className="block text-muted-foreground">
          {l.area} · {l.evidence}
        </span>
      </>
    ),
  },
  {
    head: "Times",
    num: true,
    tone: (l) => (l.severity === "high" ? "err" : l.severity === "medium" ? "warn" : "none"),
    cell: (l) => count(l.occurrences),
  },
  { head: "Lost", num: true, cell: (l) => ms(l.wastedMinutes * 60_000) },
];

const HOTSPOT_COLUMNS: ReadonlyArray<Column<WorkReport["hotspots"][number]>> = [
  {
    head: "Where",
    cell: (h) => (
      <>
        {h.project} · {h.label}
        <span className="block text-muted-foreground">
          <Clamp text={`${h.stageLabel} · ${h.detail}`} />
        </span>
      </>
    ),
  },
  { head: "Calls", num: true, cell: (h) => count(h.calls) },
  {
    head: "Fail",
    num: true,
    tone: (h) => (h.severity === "hot" ? "err" : h.severity === "warn" ? "warn" : "none"),
    cell: (h) => percent(h.failPct),
  },
  { head: "Loops", num: true, cell: (h) => count(h.loops) },
  { head: "p95", num: true, cell: (h) => ms(h.p95Ms) },
  { head: "Time", num: true, cell: (h) => ms(h.totalMs) },
  { head: "Lost", num: true, cell: (h) => ms(h.wastedMs) },
];

const LOOP_COLUMNS: ReadonlyArray<Column<WorkReport["repeatedLoops"][number]>> = [
  {
    head: "Project · thread · command",
    cell: (l) => (
      <>
        {l.projectTitle} · {l.threadTitle}
        <span className="block text-muted-foreground">
          <Clamp mono text={l.command} />
        </span>
      </>
    ),
  },
  { head: "Times", num: true, cell: (l) => count(l.count) },
  { head: "Time", num: true, cell: (l) => ms(l.totalMs) },
];

const FAILURE_COLUMNS: ReadonlyArray<Column<WorkReport["failureFamilies"][number]>> = [
  {
    head: "Kind",
    cell: (f) => (
      <>
        <span className="font-mono font-semibold">{f.family}</span>
        <span className="block text-muted-foreground">
          <Clamp mono text={f.sampleCommand} />
        </span>
      </>
    ),
  },
  { head: "Times", num: true, cell: (f) => count(f.count) },
  { head: "Threads", num: true, cell: (f) => count(f.threads) },
  { head: "Exit", num: true, cell: (f) => f.sampleExitCode ?? "–" },
  { head: "Time", num: true, cell: (f) => ms(f.totalMs) },
];

const THOUGHT_COLUMNS: ReadonlyArray<Column<ThoughtRow>> = [
  { head: "Kind", cell: (t) => words(t.id) },
  { head: "Thoughts", num: true, cell: (t) => count(t.count) },
  { head: "Share", num: true, cell: (t) => percent(t.pct) },
  { head: "Time", num: true, cell: (t) => ms(t.totalMs) },
];

const PHRASE_COLUMNS: ReadonlyArray<Column<WorkReport["phraseOutliers"][number]>> = [
  {
    head: "Phrase",
    cell: (p) => (
      <>
        <span className="font-semibold">{p.phrase}</span>
        <span className="block text-muted-foreground">
          <Clamp text={`${p.sampleThreadTitle}: ${p.sampleThought}`} />
        </span>
      </>
    ),
  },
  { head: "Times", num: true, cell: (p) => count(p.count) },
  { head: "Threads", num: true, cell: (p) => count(p.threadCount) },
  { head: "Score", num: true, cell: (p) => count(p.score) },
  { head: "Kind", num: true, cell: (p) => words(p.category).split(" ")[0] },
];

const RELIABILITY_COLUMNS: ReadonlyArray<Column<WorkReport["models"][number]>> = [
  {
    head: "Model",
    cell: (m) => (
      <Tip text={m.provider}>
        <span>{m.model}</span>
      </Tip>
    ),
  },
  { head: "Threads", num: true, cell: (m) => count(m.threads) },
  { head: "Cmds", num: true, cell: (m) => count(m.commands) },
  { head: "Try fail", num: true, cell: (m) => percent(m.attemptFailPct) },
  { head: "End fail", num: true, cell: (m) => percent(m.finalFailPct) },
  { head: "Tokens", num: true, cell: (m) => count(m.totalTokens) },
  { head: "Out", num: true, cell: (m) => count(m.outputTokens) },
  { head: "Price", num: true, cell: (m) => money(m.costUsd) },
  { head: "A thread", num: true, cell: (m) => money(m.costPerThread) },
];

export function TokenWall({
  data,
  days,
  limits,
  flags,
  onSelect,
}: {
  data: TokenSection;
  days: number;
  limits: ReadonlyArray<Limit>;
  flags: Flag[];
  onSelect: (key: string) => void;
}) {
  const ready = useDeferredValue(true, false);
  const open = useOpenThread();
  const spent = windowOf(data, days);
  const { work } = data;
  const hottest = limits[0];
  const failRate =
    work.totals.commands > 0 ? work.totals.failedCommands / work.totals.commands : null;

  const dates = data.history.byDay.map((d) => d.day);
  const dayTimes = dates.map((d) => Date.parse(`${d}T12:00:00Z`));
  const dayLabel = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  const perProvider = (key: "totalTokens" | "costUsd") =>
    PROVIDERS.map(([provider, color]) => ({
      label: provider,
      color,
      values: dates.map(
        (day) =>
          data.history.providers.find((p) => p.day === day && p.provider === provider)?.[key] ?? 0,
      ),
    }));

  return (
    <div className="@container">
      <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2">
        <h2 className="text-base font-semibold tracking-tight">Everything</h2>
        <span className="text-2xs text-muted-foreground">
          last {days}d
          {` · ${count(work.threadsScanned)} threads, ${count(work.itemsScanned)} steps read`}
        </span>
      </div>
      <Flags flags={flags} />

      <div
        data-signal="tokens.figures"
        data-filled="true"
        className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-5 @7xl:grid-cols-9"
      >
        <Figure label="Tokens" value={count(spent.tokens)} sub={`${count(spent.output)} out`} />
        <Figure label="List price" value={money(spent.cost)} sub="if bought by the token" />
        <Figure
          label="From cache"
          value={pct(spent.cacheHit)}
          sub={`${count(spent.fresh)} fresh`}
          tone={spent.cacheHit !== null && spent.cacheHit < 0.92 ? "warn" : "ok"}
        />
        <Figure
          label="Fullest plan"
          value={!hottest || hottest.used === null ? "–" : `${Math.round(hottest.used * 100)}%`}
          sub={hottest?.name}
          tone={hottest?.tone ?? "none"}
        />
        <Figure
          label="Cmds failed"
          value={pct(failRate)}
          sub={`${count(work.totals.failedCommands)} of ${count(work.totals.commands)}`}
          tone={failRate !== null && failRate >= 0.08 ? "warn" : "ok"}
        />
        <Figure
          label="Lost to retries"
          value={ms(work.retryWasteMs)}
          sub={`${percent(work.retryWastePct)} of agent time`}
        />
        <Figure label="Lost to waiting" value={ms(work.totals.waitSmellMs)} />
        <Figure
          label="Agent time"
          value={ms(work.totals.totalDurationMs)}
          sub={`${count(work.totals.toolCalls)} tool calls`}
        />
        <Figure
          label="Files changed"
          value={count(work.totals.fileChanges)}
          sub={`${count(work.totals.compactions)} compactions · ${count(work.totals.interrupts)} stops · ${count(work.totals.errors)} errors`}
        />
      </div>

      {ready ? (
        <div className="grid border-b border-border @3xl:grid-cols-2 @3xl:divide-x @3xl:divide-border">
          <Panel
            title="Tokens per day, 30d"
            right={<Legend series={PROVIDERS.map(([label, color]) => ({ label, color }))} />}
          >
            <TimeChart
              signal="tokens.daily"
              className="h-36"
              times={dayTimes}
              timeLabel={dayLabel}
              bars={perProvider("totalTokens")}
            />
          </Panel>
          <Panel
            title="List price per day, 30d"
            right={`${money(sum(data.history.byDay.map((d) => d.costUsd)))} in 30d`}
          >
            <TimeChart
              signal="tokens.cost"
              className="h-36"
              times={dayTimes}
              timeLabel={dayLabel}
              format={money}
              bars={perProvider("costUsd")}
            />
          </Panel>
        </div>
      ) : null}

      {ready ? (
        <Board>
          <Panel title="Plan limits" right="used, pace and when it runs out">
            <DataTable
              signal="tokens.pools"
              rows={limits}
              rowKey={(l) => l.key}
              onRow={(l) => onSelect(l.key)}
              empty={"No provider is switched on."}
              columns={POOL_COLUMNS}
            />
          </Panel>
          <Panel title="Tokens by model" right={`${days}d · list price`}>
            <DataTable
              signal="tokens.models"
              rows={byName(data.history.byModel)}
              rowKey={(m) => m.model}
              cap={12}
              columns={MODEL_COLUMNS}
            />
          </Panel>
          <Work work={work} onOpen={open} />
        </Board>
      ) : null}

      {ready ? <Traces runs={work.recentItems} onOpen={open} /> : null}
    </div>
  );
}

function Work({ work, onOpen }: { work: WorkReport; onOpen: (threadId: string) => void }) {
  const times = work.timeline.map((t) => Date.parse(`${t.bucket}:00:00Z`));
  const thoughts = Object.entries(work.thoughtBreakdown)
    .map(([id, v]) => ({ id, ...v }))
    .toSorted((a, b) => b.count - a.count);
  return (
    <>
      <Panel
        title="Commands and tool calls by hour"
        right={
          <Legend
            series={[
              { label: "failed", color: INK.err },
              { label: "commands", color: INK.quiet },
              { label: "tools", color: INK.one },
            ]}
          />
        }
      >
        <TimeChart
          signal="tokens.timeline"
          className="h-28"
          times={times}
          timeLabel={(at) => stampOf(at)}
          bars={[
            { label: "failed", color: INK.err, values: work.timeline.map((t) => t.failedCommands) },
            {
              label: "commands",
              color: INK.quiet,
              values: work.timeline.map((t) => Math.max(0, t.commands - t.failedCommands)),
            },
            { label: "tools", color: INK.one, values: work.timeline.map((t) => t.toolCalls) },
          ]}
        />
        <Note>Thoughts by hour, and those that sound stuck</Note>
        <TimeChart
          className="h-16"
          times={times}
          timeLabel={(at) => stampOf(at)}
          lines={[
            { label: "thoughts", color: INK.one, values: work.timeline.map((t) => t.thoughts) },
            {
              label: "stuck",
              color: INK.three,
              values: work.timeline.map((t) => t.frictionThoughts),
            },
          ]}
        />
      </Panel>
      <Panel title="By project" right={`${work.windowDays}d`}>
        <DataTable
          signal="tokens.projects"
          rows={work.projects}
          rowKey={(p) => p.projectId ?? p.projectTitle}
          columns={PROJECT_BUDGET_COLUMNS}
        />
      </Panel>
      <Panel title="Where agent time went">
        <DataTable
          signal="tokens.stages"
          rows={work.stages}
          rowKey={(s) => s.id}
          columns={STAGE_COLUMNS}
        />
      </Panel>
      <Panel title="Commands and tools" right="most time first">
        <DataTable
          signal="tokens.tools"
          rows={work.toolStats.filter(
            (t) =>
              !/^(?:reasoning|run schedule|pidout\s*=|preparing workspace)$/i.test(t.name.trim()),
          )}
          rowKey={(t) => `${t.kind}${t.name}`}
          cap={12}
          columns={TOOL_COLUMNS}
        />
      </Panel>
      <Panel title="What to fix first">
        <DataTable
          signal="tokens.leads"
          rows={work.leads}
          rowKey={(l) => l.id}
          onRow={(l) => onOpen(l.sampleThreadIds[0] ?? "")}
          empty="No repeating waste found."
          columns={LEAD_COLUMNS}
        />
      </Panel>
      <Panel title="Hot spots" right="project, stage, command">
        <DataTable
          signal="tokens.hotspots"
          rows={work.hotspots}
          rowKey={(h) => h.id}
          onRow={(h) => onOpen(h.sampleThreadId ?? "")}
          columns={HOTSPOT_COLUMNS}
        />
      </Panel>
      <Panel title="Same command, over and over">
        <DataTable
          signal="tokens.loops"
          rows={work.repeatedLoops}
          rowKey={(l, i) => `${l.threadId}${i}`}
          onRow={(l) => onOpen(l.threadId)}
          columns={LOOP_COLUMNS}
        />
      </Panel>
      <Panel title="Failures by kind">
        <DataTable
          signal="tokens.failures"
          rows={work.failureFamilies}
          rowKey={(f) => f.family}
          onRow={(f) => onOpen(f.threadId)}
          columns={FAILURE_COLUMNS}
        />
      </Panel>
      <Panel title="Waits and polling">
        <DataTable
          signal="tokens.waits"
          rows={work.waitSmells}
          rowKey={(r) => r.id}
          onRow={(r) => onOpen(r.threadId)}
          columns={RUN_COLUMNS}
        />
      </Panel>
      <Panel title="Slowest steps">
        <DataTable
          signal="tokens.slowest"
          rows={work.slowestItems}
          rowKey={(r) => r.id}
          onRow={(r) => onOpen(r.threadId)}
          columns={RUN_COLUMNS}
        />
      </Panel>
      <Panel title="What the thinking was about">
        <DataTable
          signal="tokens.thoughts"
          rows={thoughts}
          rowKey={(t) => t.id}
          columns={THOUGHT_COLUMNS}
        />
      </Panel>
      <Panel title="Phrases that keep coming up">
        <DataTable
          signal="tokens.phrases"
          rows={work.phraseOutliers}
          rowKey={(p) => p.phrase}
          onRow={(p) => onOpen(p.sampleThreadId)}
          columns={PHRASE_COLUMNS}
        />
      </Panel>
      <Panel title="How each model did" right={`${work.windowDays}d`}>
        <DataTable
          signal="tokens.reliability"
          rows={work.models}
          rowKey={(m) => `${m.provider}${m.model}`}
          columns={RELIABILITY_COLUMNS}
        />
      </Panel>
    </>
  );
}
