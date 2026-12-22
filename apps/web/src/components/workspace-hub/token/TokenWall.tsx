// The Token Control wall: limits, what was burned, what agents did with it and how work was routed,
// all on screen at once.
import { useDeferredValue } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";

import { useJonLabEnabled } from "../../../hooks/useJonLabs";
import { Board, Figure, Panel } from "../telemetry/bits";
import { BarList, INK, Legend, Note, TimeChart } from "../telemetry/charts";
import { ago, count, dayKey, hourOf, ms, pct, stampOf, sum } from "../telemetry/format";
import { Clamp, DataTable, Facts, Flags, TextButton, type Flag } from "../wall/parts";
import { useOpenThread } from "../wall/useOpenThread";
import { atZero, money, window as windowOf, type Limit } from "./model";
import { Traces } from "./Traces";
import type { Insights, ModelRow, TokenSection } from "./types";

const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : pct(v / 100);
const PROVIDERS = [
  ["claude", INK.one],
  ["codex", INK.two],
  ["antigravity", INK.three],
  ["opencode", INK.quiet],
] as const;
const words = (id: string) => id.replaceAll("_", " ");

/** The same model sold by two providers is one line. */
function byName(rows: ModelRow[]) {
  const out = new Map<string, ModelRow & { providers: string[] }>();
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

export function TokenWall({
  data,
  days,
  limits,
  flags,
  now,
  onSelect,
}: {
  data: TokenSection;
  days: number;
  limits: ReadonlyArray<Limit>;
  flags: Flag[];
  now: number;
  onSelect: (key: string) => void;
}) {
  const ready = useDeferredValue(true, false);
  const open = useOpenThread();
  const spent = windowOf(data, days);
  const work = data.insights;
  const hottest = limits.find((l) => l.pool);
  const routing = data.ettin?.routing;
  const failRate =
    work && work.totals.commands > 0 ? work.totals.failedCommands / work.totals.commands : null;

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
          {work ? ` · ${count(work.threadsScanned)} threads, ${count(work.itemsScanned)} steps read` : ""}
        </span>
      </div>
      <Flags flags={flags} />

      <div
        data-signal="tokens.figures"
        data-filled="true"
        className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-5 @4xl:grid-cols-10"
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
          label="Hottest pool"
          value={hottest?.used === null || !hottest ? "–" : `${Math.round(hottest.used * 100)}%`}
          sub={hottest?.name}
          tone={hottest?.tone ?? "none"}
        />
        <Figure
          label="Commands failed"
          value={pct(failRate)}
          sub={work ? `${count(work.totals.failedCommands)} of ${count(work.totals.commands)}` : undefined}
          tone={failRate !== null && failRate >= 0.08 ? "warn" : "ok"}
        />
        <Figure
          label="Lost to retries"
          value={ms(work?.retryWasteMs)}
          sub={work ? `${percent(work.retryWastePct)} of agent time` : undefined}
        />
        <Figure label="Lost to waiting" value={ms(work?.totals.waitSmellMs)} />
        <Figure
          label="Agent time"
          value={ms(work?.totals.totalDurationMs)}
          sub={work ? `${count(work.totals.toolCalls)} tool calls` : undefined}
        />
        <Figure
          label="Files changed"
          value={count(work?.totals.fileChanges)}
          sub={
            work
              ? `${count(work.totals.compactions)} compactions · ${count(work.totals.interrupts)} stops · ${count(work.totals.errors)} errors`
              : undefined
          }
        />
        <Figure
          label="Routed, 24h"
          value={routing?.available ? count(routing.tagged24h) : "–"}
          sub={routing?.available ? `${count(routing.taggedTotal)} in all` : "no log"}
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
          <Panel title="List price per day, 30d" right={`${money(sum(data.history.byDay.map((d) => d.costUsd)))} in 30d`}>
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
          <Panel title="Plan pools" right="used, pace and when it runs out">
            <DataTable
              signal="tokens.pools"
              rows={limits.filter((l) => l.pool)}
              rowKey={(l) => l.key}
              onRow={(l) => onSelect(l.key)}
              empty={data.quotas.error ?? "No plan pool reading."}
              columns={[
                { head: "Pool", cell: (l) => l.name },
                {
                  head: "Used",
                  num: true,
                  tone: (l) => l.tone,
                  cell: (l) => percent(l.pool!.usedPct),
                },
                { head: "An hour", num: true, cell: (l) => percent(l.pool!.burnPctPerH) },
                {
                  head: "Resets",
                  num: true,
                  cell: (l) => (l.pool!.resetsAt ? stampOf(l.pool!.resetsAt) : "–"),
                },
                {
                  head: "Runs out",
                  num: true,
                  cell: (l) => (l.pool!.runsOutAt ? stampOf(l.pool!.runsOutAt) : "–"),
                },
              ]}
            />
          </Panel>
          <Panel title="Tokens by model" right={`${days}d · list price`}>
            <DataTable
              signal="tokens.models"
              rows={byName(data.history.byModel)}
              rowKey={(m) => m.model}
              cap={12}
              columns={[
                { head: "Model", cell: (m) => <span title={m.providers.join(", ")}>{m.model}</span> },
                { head: "Total", num: true, cell: (m) => count(m.totalTokens) },
                {
                  head: "Cache",
                  num: true,
                  cell: (m) =>
                    pct(m.cachedTokens / Math.max(1, m.cachedTokens + m.inputTokens)),
                },
                { head: "Out", num: true, cell: (m) => count(m.outputTokens) },
                { head: "Think", num: true, cell: (m) => count(m.reasoningTokens) },
                { head: "Price", num: true, cell: (m) => money(m.costUsd) },
              ]}
            />
          </Panel>
          {work ? <Work work={work} onOpen={open} /> : null}
          <Ettin data={data} now={now} />
          <Observed data={data} />
        </Board>
      ) : null}

      {ready && work ? <Traces runs={work.recentItems} onOpen={open} /> : null}
      {ready ? <Ledger data={data} limits={limits} now={now} onSelect={onSelect} /> : null}
    </div>
  );
}

function Work({ work, onOpen }: { work: Insights; onOpen: (threadId: string) => void }) {
  const times = work.timeline.map((t) => Date.parse(`${t.bucket}:00:00Z`));
  const thoughts = Object.entries(work.thoughtBreakdown)
    .map(([id, v]) => ({ id, ...v }))
    .toSorted((a, b) => b.count - a.count);
  const runColumns = [
    {
      head: "Project · command",
      cell: (r: Insights["slowestItems"][number]) => (
        <Clamp mono text={`${r.projectTitle} · ${r.input ?? r.toolName ?? r.type}`} />
      ),
    },
    { head: "Took", num: true, cell: (r: Insights["slowestItems"][number]) => ms(r.durationMs) },
  ];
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
          rows={work.projectBudgets}
          rowKey={(p) => p.projectId ?? p.projectTitle}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Where agent time went">
        <DataTable
          signal="tokens.stages"
          rows={work.assemblyLine}
          rowKey={(s) => s.id}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Commands and tools" right="most time first">
        <DataTable
          signal="tokens.tools"
          rows={work.toolStats.filter(
            (t) => !/^(?:reasoning|run schedule|pidout\s*=|preparing workspace)$/i.test(t.name.trim()),
          )}
          rowKey={(t) => `${t.kind}${t.name}`}
          cap={12}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="What to fix first">
        <DataTable
          signal="tokens.leads"
          rows={work.leads}
          rowKey={(l) => l.id}
          onRow={(l) => onOpen(l.sampleThreadIds[0] ?? "")}
          empty="No repeating waste found."
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Hot spots" right="project, stage, command">
        <DataTable
          signal="tokens.hotspots"
          rows={work.hotspots}
          rowKey={(h) => h.id}
          onRow={(h) => onOpen(h.sampleThreadId ?? "")}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Same command, over and over">
        <DataTable
          signal="tokens.loops"
          rows={work.repeatedLoops}
          rowKey={(l, i) => `${l.threadId}${i}`}
          onRow={(l) => onOpen(l.threadId)}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Failures by kind">
        <DataTable
          signal="tokens.failures"
          rows={work.failureFamilies}
          rowKey={(f) => f.family}
          onRow={(f) => onOpen(f.threadId ?? "")}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="Waits and polling">
        <DataTable
          signal="tokens.waits"
          rows={work.waitSmells}
          rowKey={(r) => r.id}
          onRow={(r) => onOpen(r.threadId)}
          columns={runColumns}
        />
      </Panel>
      <Panel title="Slowest steps">
        <DataTable
          signal="tokens.slowest"
          rows={work.slowestItems}
          rowKey={(r) => r.id}
          onRow={(r) => onOpen(r.threadId)}
          columns={runColumns}
        />
      </Panel>
      <Panel title="What the thinking was about">
        <DataTable
          signal="tokens.thoughts"
          rows={thoughts}
          rowKey={(t) => t.id}
          columns={[
            { head: "Kind", cell: (t) => words(t.id) },
            { head: "Thoughts", num: true, cell: (t) => count(t.count) },
            { head: "Share", num: true, cell: (t) => percent(t.pct) },
            { head: "Time", num: true, cell: (t) => ms(t.totalMs) },
          ]}
        />
      </Panel>
      <Panel title="Phrases that keep coming up">
        <DataTable
          signal="tokens.phrases"
          rows={work.phraseOutliers}
          rowKey={(p) => p.phrase}
          onRow={(p) => onOpen(p.sampleThreadId)}
          columns={[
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
          ]}
        />
      </Panel>
      <Panel title="How each model did" right={`${work.windowDays}d`}>
        <DataTable
          signal="tokens.reliability"
          rows={work.modelReliability}
          rowKey={(m) => `${m.provider}${m.model}`}
          columns={[
            { head: "Model", cell: (m) => <span title={m.provider}>{m.model}</span> },
            { head: "Threads", num: true, cell: (m) => count(m.threads) },
            { head: "Cmds", num: true, cell: (m) => count(m.commands) },
            { head: "Try fail", num: true, cell: (m) => percent(m.attemptFailPct) },
            { head: "End fail", num: true, cell: (m) => percent(m.finalFailPct) },
            { head: "Tokens", num: true, cell: (m) => count(m.totalTokens) },
            { head: "Out", num: true, cell: (m) => count(m.outputTokens) },
            { head: "Price", num: true, cell: (m) => money(m.costUsd) },
            { head: "A thread", num: true, cell: (m) => money(m.costPerThread) },
          ]}
        />
      </Panel>
    </>
  );
}

function Ettin({ data, now }: { data: TokenSection; now: number }) {
  const navigate = useNavigate();
  const pageOn = useJonLabEnabled("ettin-page");
  const ettin = data.ettin;
  if (!ettin) return null;
  const { health, routing, tiers, dashboard } = ettin;
  const heads = [
    ["Route", health.heads.routeLoaded],
    ["Task sizer", health.heads.taskSizerLoaded],
    ["Reranker", health.heads.rerankerLoaded],
    ["Side lane", health.heads.sideLaneLoaded],
    ["Profiler", health.heads.unifiedProfilerLoaded],
  ] as const;
  return (
    <>
      <Panel
        title="Ettin"
        right={
          pageOn ? (
            <TextButton onClick={() => void navigate({ to: "/ettin" })}>
              Open Ettin <ArrowUpRightIcon className="inline size-3" />
            </TextButton>
          ) : undefined
        }
      >
        <Facts
          signal="tokens.ettin"
          items={[
            ["State", health.ok ? "answering" : (health.error ?? "offline"), health.ok ? "ok" : "err"],
            ["Model", health.modelVersion ?? health.model ?? "–"],
            ["Stage", [health.modelStage, health.precision].filter(Boolean).join(" · ") || "–"],
            ["Versions", `schema ${health.schemaVersion ?? "–"} · sizer ${health.taskSizerVersion ?? "–"}`],
            ["Up since", health.startedAt ? stampOf(health.startedAt) : "–"],
            ["Catalog", `${count(health.catalogVectors)} vectors · ${count(health.memoryDescriptions)} memories`],
            [
              "Log queue",
              `${count(health.telemetryPending)} waiting · ${count(health.telemetryDropped)} dropped`,
              health.telemetryDropped ? "warn" : "ok",
            ],
            ["Process", `${count(health.rssMb)} MB · ${count(health.intraThreads)} threads · ${count(health.cacheSize)} cached`],
            ...heads.map(([name, ok]) => [name, ok ? "loaded" : "not loaded", ok ? "ok" : "warn"] as const),
            ...Object.entries(health.lanes).map(
              ([name, lane]) =>
                [
                  `Lane ${name}`,
                  `${lane.mode ?? `${lane.availablePermits ?? "–"} of ${lane.capacity ?? "–"} free`} · ${(lane.routes ?? []).join(", ")}`,
                ] as const,
            ),
            [
              "Learning page",
              dashboard?.updatedAt ? `saved ${ago(Date.parse(dashboard.updatedAt), now)} ago` : "none",
            ],
          ]}
        />
      </Panel>
      {routing?.available ? (
        <Panel title="Task size and drift" right="24h">
          <BarList
            signal="tokens.complexity"
            rows={routing.complexityCounts.map((c) => [c.level, c.count] as const)}
          />
          <BarList
            signal="tokens.drift"
            rows={routing.driftCounts.map((d) => [d.kind, d.count] as const)}
            color="var(--viz-3)"
          />
        </Panel>
      ) : null}
      {routing?.recentRoutes.length ? (
        <Panel title="Routed work" right={`latest ${routing.recentRoutes.length}`}>
          <DataTable
            signal="tokens.routes"
            rows={routing.recentRoutes}
            rowKey={(r) => r.decision_id}
            cap={10}
            columns={[
              { head: "When", cell: (r) => stampOf(Date.parse(r.ts)) },
              {
                head: "Picked",
                cell: (r) => (
                  <>
                    {r.chosen_model ?? "?"}
                    {r.chosen_effort ? ` ${r.chosen_effort}` : ""}
                    <span className="block text-muted-foreground">
                      {[r.chosen_provider, r.task_complexity, r.stream, r.outcome].filter(Boolean).join(" · ")}
                    </span>
                  </>
                ),
              },
              {
                head: "Task",
                width: "w-1/2",
                cell: (r) => (
                  <>
                    <Clamp text={r.prompt_preview ?? "–"} />
                    {r.why?.length ? (
                      <span className="line-clamp-1 text-muted-foreground" title={r.why.join(" · ")}>
                        {r.why.join(" · ")}
                      </span>
                    ) : null}
                  </>
                ),
              },
              { head: "Ran", num: true, cell: (r) => ms(r.wall_ms) },
              { head: "Out", num: true, cell: (r) => count(r.output_tok) },
              {
                head: "Project",
                num: true,
                cell: (r) => (
                  <span title={r.project ?? ""}>{(r.project ?? "–").replace(/^mcp:/, "").slice(0, 8)}</span>
                ),
              },
            ]}
          />
        </Panel>
      ) : null}
      {tiers.available ? (
        <Panel title="Model tiers" right={`${count(tiers.todayTotalTurns)} turns today`}>
          <DataTable
            signal="tokens.tiers"
            rows={tiers.tiers}
            rowKey={(t) => `${t.tier}${t.account}${t.slug}`}
            columns={[
              {
                head: "Job",
                cell: (t) => (
                  <>
                    <span className="font-semibold">{t.job}</span>
                    <span className="block text-muted-foreground">
                      {t.displayName} · {t.account} · {t.source}
                    </span>
                  </>
                ),
              },
              {
                head: "State",
                num: true,
                tone: (t) => (t.limitStatus === "ok" ? "ok" : "warn"),
                cell: (t) => t.limitStatus,
              },
              {
                head: "Left",
                num: true,
                cell: (t) =>
                  t.remainingPct !== null
                    ? percent(t.remainingPct)
                    : t.creditsRemainingUsd !== null
                      ? money(t.creditsRemainingUsd)
                      : "–",
              },
              { head: "Today", num: true, cell: (t) => `${count(t.todayTurns)} · ${percent(t.todaySharePct)}` },
              {
                head: "Scores",
                num: true,
                cell: (t) =>
                  t.benchmark
                    ? `${t.benchmark.intelligence ?? "–"}/${t.benchmark.engineering ?? "–"}/${t.benchmark.ops ?? "–"} · $${t.benchmark.cost ?? "–"}`
                    : "–",
              },
              {
                head: "Seen",
                num: true,
                cell: (t) => (t.observedAt ? hourOf(Date.parse(`${t.observedAt}Z`)) : "–"),
              },
            ]}
          />
        </Panel>
      ) : null}
    </>
  );
}

function Observed({ data }: { data: TokenSection }) {
  const pools = Object.values(data.rates.pools);
  if (!pools.length) return null;
  return (
    <>
      <Panel title="Where limits really bite" right={`${data.rates.days ?? "–"}d of requests`}>
        <DataTable
          signal="tokens.rates"
          rows={pools.toSorted((a, b) => b.burst.requests - a.burst.requests)}
          rowKey={(p) => p.pool}
          columns={[
            { head: "Pool", cell: (p) => <span title={p.models.join(", ")}>{p.pool}</span> },
            { head: "Requests", num: true, cell: (p) => count(p.burst.requests) },
            {
              head: "Limit hits",
              num: true,
              tone: (p) => (p.burst.rateLimitHits ? "warn" : "none"),
              cell: (p) => count(p.burst.rateLimitHits),
            },
            { head: "At once", num: true, cell: (p) => count(p.burst.recommendedSafeConcurrency) },
            { head: "A minute", num: true, cell: (p) => count(p.burst.recommendedSafeRpm) },
            {
              head: "Week holds",
              num: true,
              cell: (p) => count(p.windows.week?.inferred100PctPromptTokens),
            },
          ]}
        />
        <Note>
          Read from{" "}
          {Object.entries(data.rates.sources)
            .map(([name, n]) => `${count(n)} ${name}`)
            .join(", ")}
          .
        </Note>
      </Panel>
      <Panel title="Prompt size by model" right={`${data.rates.days ?? "–"}d`}>
        <DataTable
          signal="tokens.rateModels"
          rows={data.rates.models}
          rowKey={(m) => `${m.pool}${m.model}`}
          columns={[
            { head: "Model", cell: (m) => <span title={m.pool}>{m.model}</span> },
            { head: "Turns", num: true, cell: (m) => count(m.turns) },
            { head: "Prompt", num: true, cell: (m) => count(m.totalPromptTokens) },
            { head: "Fresh", num: true, cell: (m) => count(m.uncachedTokens) },
            { head: "Out", num: true, cell: (m) => count(m.outputTokens) },
            { head: "Cache", num: true, cell: (m) => percent(m.cacheHitPct) },
            { head: "A turn", num: true, cell: (m) => count(m.medianPromptPerTurn) },
            { head: "Hits", num: true, cell: (m) => count(m.rateLimitHits) },
          ]}
        />
      </Panel>
    </>
  );
}

function Ledger({
  data,
  limits,
  now,
  onSelect,
}: {
  data: TokenSection;
  limits: ReadonlyArray<Limit>;
  now: number;
  onSelect: (key: string) => void;
}) {
  const cost = data.budget.selfCost;
  const built = data.budget.generatedAt ? Date.parse(data.budget.generatedAt) : null;
  return (
    <section className="border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-1">
        <h3 className="text-xs font-semibold">Every limit, credit and cap</h3>
        <span className="text-3xs text-muted-foreground">
          {data.budget.entries.length} tracked
          {built ? ` · built ${ago(built, now)} ago` : ""}
          {cost ? ` · building it took ${ms(cost.cpuMs)} of processor, ${money(cost.usd)}` : ""}
        </span>
      </div>
      <DataTable
        signal="tokens.ledger"
        cap={16}
        rows={limits.filter((l) => l.entry)}
        rowKey={(l) => l.key}
        onRow={(l) => onSelect(l.key)}
        empty={data.budget.error ?? "Not built yet."}
        columns={[
          {
            head: "Service",
            width: "w-1/4",
            cell: (l) => (
              <>
                {l.name}
                {l.entry!.comingChanges?.length || l.entry!.unknownWhy ? (
                  <span className="block text-muted-foreground">
                    <Clamp
                      text={
                        l.entry!.unknownWhy ??
                        l.entry!.comingChanges!.map((c) => `${c.label}: ${c.runOutLabel}`).join(" · ")
                      }
                    />
                  </span>
                ) : null}
              </>
            ),
          },
          { head: "Left", tone: (l) => l.tone, cell: (l) => l.left },
          { head: "Comes back", cell: (l) => <Clamp text={l.entry!.cadenceLabel} /> },
          { head: "Runs out", cell: (l) => l.entry!.runOutLabel },
          {
            head: "At zero",
            tone: (l) => (l.entry!.atZero === "charges-real-money" ? "warn" : "none"),
            cell: (l) => atZero(l.entry!),
          },
          { head: "Source", cell: (l) => <Clamp text={l.entry!.source} /> },
          {
            head: "Read",
            num: true,
            tone: (l) => (l.entry!.stale ? "warn" : "none"),
            cell: (l) =>
              l.entry!.readAt
                ? `${ago(Date.parse(l.entry!.readAt), now)}${l.entry!.stale ? " old" : ""}`
                : "never",
          },
        ]}
      />
    </section>
  );
}
