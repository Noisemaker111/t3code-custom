// The Telemetry wall: every signal is a chart or a ranked list on screen at once, packed in columns
// so nothing waits behind a tab.
import type { Alert } from "@t3tools/shared/telemetrySections";
import { useDeferredValue } from "react";

import { cn } from "../../../lib/utils";
import {
  Board,
  Capped,
  countryName,
  Dot,
  Figure,
  Panel,
  Problems,
  stateWord,
  statusLabel,
  titleCase,
  TONE_TEXT,
} from "./bits";
import { BarList, Columns, INK, Legend, Note, Spark, Strip, TimeChart } from "./charts";
import { ago, bytes, count, dayKey, hourOf, last, ms, pct, stampOf, sum, usd } from "./format";
import type { Fleet, Row } from "./model";
import { slice, uptimeCells, watchedSpan, type Range, type Subject } from "./subject";

export interface WallProps {
  fleet: Fleet;
  subject: Subject;
  selected: string | null;
  onSelect: (name: string | null) => void;
  range: Range;
  quiet: boolean;
  onQuiet: () => void;
  alerts: Alert[];
}

/** A window barely watched says how little its figure rests on. */
function watchedNote(row: Row): string | undefined {
  const window = row.report.uptime?.windows["30d"];
  if (!window || window.complete) return undefined;
  return `${Math.round(window.watchedSeconds / 3600)}h watched`;
}

const LIST_COLS =
  "grid grid-cols-[minmax(0,1fr)_4.5rem_2.75rem_2.75rem_2.5rem] items-center gap-x-2 px-3";

function ListRow({ row, active, onSelect }: { row: Row; active: boolean; onSelect: () => void }) {
  const spark = row.hours && sum(row.hours.n) > 0 ? row.hours : null;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active}
      className={cn(
        LIST_COLS,
        "h-7 w-full cursor-pointer pointer-coarse:h-9 text-left text-2xs hover:bg-muted",
        "[contain-intrinsic-size:auto_1.75rem] [content-visibility:auto]",
        active && "bg-accent",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Dot tone={row.tone} />
        <span
          className={cn("truncate font-medium", TONE_TEXT[row.tone === "ok" ? "ok" : row.tone])}
        >
          {row.name}
        </span>
      </span>
      <span data-signal="list.trend">
        {spark ? (
          <Spark values={slice(spark.n, 72)} errors={slice(spark.err, 72)} />
        ) : (
          <Spark values={row.commits30} color="color-mix(in srgb, var(--viz-2) 70%, transparent)" />
        )}
      </span>
      <span className="text-right">{ms(row.main?.p50)}</span>
      <span className="text-right text-muted-foreground">{ms(row.main?.p99)}</span>
      <span
        className={cn(
          "text-right",
          row.main && row.main.errorRate >= 0.01 ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {pct(row.main?.errorRate)}
      </span>
    </button>
  );
}

export function WallList({ fleet, selected, onSelect, quiet, onQuiet }: WallProps) {
  const groups = [
    { key: "live", title: "Watched from outside" },
    { key: "code", title: "Code and local services" },
    { key: "quiet", title: "Other repos" },
  ] as const;
  return (
    <div className="pb-4">
      <div
        className={cn(
          LIST_COLS,
          "sticky top-0 z-10 h-6 border-b border-border bg-background text-3xs text-muted-foreground",
        )}
      >
        <span>Project</span>
        <span>72h volume</span>
        <span className="text-right">p50</span>
        <span className="text-right">p99</span>
        <span className="text-right">err</span>
      </div>
      <button
        type="button"
        onClick={() => onSelect(null)}
        aria-current={selected === null}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center justify-between px-3 text-left text-xs font-semibold hover:bg-muted",
          selected === null && "bg-accent",
        )}
      >
        <span>All projects</span>
        <span className="text-2xs font-normal text-muted-foreground">
          {fleet.rows.filter((r) => r.tone === "err").length} down ·{" "}
          {fleet.rows.filter((r) => r.tone === "warn").length} failing
        </span>
      </button>
      {groups.map((g) => {
        const rows = fleet.rows.filter((r) => r.group === g.key);
        if (!rows.length) return null;
        return (
          <div key={g.key}>
            <div className="flex items-baseline justify-between border-t border-border px-3 pt-2 pb-1 text-3xs text-muted-foreground">
              <span className="font-semibold">
                {g.title} · {rows.length}
              </span>
              {g.key === "quiet" ? (
                <button type="button" onClick={onQuiet} className="cursor-pointer underline">
                  {quiet ? "Hide" : "Show"}
                </button>
              ) : null}
            </div>
            {g.key !== "quiet" || quiet ? (
              <Capped items={rows} cap={150}>
                {(row) => (
                  <ListRow
                    key={row.name}
                    row={row}
                    active={selected === row.name}
                    onSelect={() => onSelect(row.name)}
                  />
                )}
              </Capped>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function WallDetail({ fleet, subject: s, range, onSelect, alerts }: WallProps) {
  // The name and headline numbers answer the tap at once; the board follows in slices.
  const ready = useDeferredValue(true, false);
  const row = s.row;
  const times = slice(s.times, range);
  const marks = s.marks;
  const down = fleet.rows.filter((r) => r.tone === "err").length;
  const failing = fleet.rows.filter((r) => r.tone === "warn").length;
  const watched = fleet.rows.filter((r) => r.report.uptime);
  const runs = s.hours ? sum(last(s.hours.n, 24)) : 0;
  const errs = s.hours ? sum(last(s.hours.err, 24)) : 0;
  const latency = row && s.hours ? s.hours : null;
  const dayTimes = s.days.map((d) => Date.parse(`${d}T12:00:00Z`));
  const dayLabel = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  const hist = s.histograms[0];
  const spend7 = sum(s.spend.map((p) => sum(last(p.usd, 7))));
  const bins = fleet.bins;
  const probeSpan = watchedSpan(
    s.probes.map((p) => p.n),
    range,
  );

  return (
    <div className="@container">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 pt-2">
        <h2 className="text-base font-semibold tracking-tight">{s.name}</h2>
        {row ? (
          <span className={cn("text-2xs", TONE_TEXT[row.tone])}>
            {stateWord(row)}
            {row.main ? ` · ${row.main.op} (${row.main.source})` : ""}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">
            {watched.length - down} of {watched.length} watched are up · {failing} failing something
          </span>
        )}
      </div>
      <div className="px-3 pt-0.5">
        <Problems rows={s.rows} onSelect={onSelect} />
        {!row && alerts.length ? (
          <ul data-signal="alerts" data-filled="true" className="text-2xs">
            {alerts.slice(0, 4).map((a) => (
              <li key={`${a.from}${a.text}`} className="truncate text-muted-foreground">
                <span className="font-semibold text-foreground">{a.from}</span> {a.text}
                {a.count > 1 ? ` · ${a.count} times` : ""}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-5 @4xl:grid-cols-10">
        {row ? (
          <>
            <Figure
              label={`p50 (${row.main?.window ?? "24h"})`}
              value={ms(row.main?.p50)}
              signal="latency.windows"
            />
            <Figure label="p90" value={ms(row.main?.p90)} />
            <Figure label="p99" value={ms(row.main?.p99)} />
          </>
        ) : (
          <>
            <Figure label="Down" value={String(down)} tone={down ? "err" : "ok"} />
            <Figure label="Failing" value={String(failing)} tone={failing ? "warn" : "ok"} />
            <Figure
              label="With data"
              value={count(fleet.rows.filter((r) => r.group !== "quiet").length)}
            />
          </>
        )}
        <Figure
          label="Runs, 24h"
          value={count(runs)}
          sub={errs ? `${count(errs)} failed` : "none failed"}
          tone={errs && errs / Math.max(1, runs) >= 0.01 ? "err" : "ok"}
        />
        <Figure
          label="Uptime, 30d"
          value={
            row
              ? pct(row.uptime30)
              : pct(
                  watched.length ? sum(watched.map((r) => r.uptime30 ?? 0)) / watched.length : null,
                )
          }
          sub={row ? watchedNote(row) : undefined}
          signal="uptime.windows"
        />
        <Figure label="Visits, 7d" value={count(s.visits ? sum(last(s.visits.visits, 7)) : null)} />
        <Figure
          label="Requests, 7d"
          value={count(s.web ? sum(last(s.web.requests, 7)) : row?.requests7)}
        />
        <Figure label="Commits, 7d" value={count(sum(last(s.commits, 7)))} />
        <Figure
          label={row ? "Last deploy" : "Deploys, 7d"}
          value={
            row
              ? row.deployAt
                ? `${ago(row.deployAt, fleet.now)} ago`
                : "–"
              : count(s.deploys.filter((d) => d.at > fleet.now - 7 * 86_400_000).length)
          }
          sub={row?.report.deploy?.version}
          signal="deploy.last"
        />
        <Figure
          label={row && row.name !== "t3code-custom" ? "Tasks, 30d" : "Agent spend, 7d"}
          value={row && row.name !== "t3code-custom" ? count(sum(s.agents.n)) : usd(spend7)}
        />
      </div>

      {ready && ((latency && sum(latency.n) > 0) || s.hours) ? (
        <div className="grid border-b border-border @3xl:grid-cols-2 @3xl:divide-x @3xl:divide-border">
          {latency ? (
            <Panel
              title="Response time by hour, log scale"
              right={
                <Legend
                  series={[
                    { label: "p50", color: INK.one },
                    { label: "p90", color: INK.two },
                    { label: "p99", color: INK.three },
                  ]}
                />
              }
            >
              <TimeChart
                signal="latency.hourly"
                className="min-h-36 flex-1"
                log
                times={times}
                marks={marks}
                format={ms}
                timeLabel={(at) => stampOf(at)}
                lines={[
                  { label: "p50", color: INK.one, values: slice(latency.p50, range) },
                  { label: "p90", color: INK.two, values: slice(latency.p90, range) },
                  { label: "p99", color: INK.three, values: slice(latency.p99, range) },
                ]}
              />
            </Panel>
          ) : (
            <Panel
              title="Outside response time, typical per hour"
              right={`${probeSpan}h watched · slowest first`}
            >
              <div className="grid grid-cols-2 gap-x-3 @5xl:grid-cols-3">
                <Capped
                  items={watched
                    .map((r) => ({ r, p50: slice(r.series?.probes[0]?.p50 ?? [], probeSpan) }))
                    .map((x) => ({ ...x, now: x.p50.findLast((v) => v !== null) ?? null }))
                    .toSorted((a, b) => (b.now ?? Infinity) - (a.now ?? Infinity))}
                  cap={60}
                >
                  {({ r, p50, now }) => (
                    <button
                      key={r.name}
                      type="button"
                      onClick={() => onSelect(r.name)}
                      className="flex cursor-pointer items-center gap-1.5 text-left text-3xs hover:bg-muted"
                    >
                      <span
                        className={cn(
                          "w-28 shrink-0 truncate",
                          TONE_TEXT[r.tone === "err" ? "err" : "ok"],
                        )}
                      >
                        {r.name}
                      </span>
                      <Spark className="h-3" color="var(--viz-1)" values={p50} />
                      <span className="w-9 shrink-0 text-right">
                        {r.tone === "err" ? "down" : ms(now)}
                      </span>
                    </button>
                  )}
                </Capped>
              </div>
            </Panel>
          )}
          {s.hours ? (
            <Panel
              title={
                row?.main?.source === "Cloudflare analytics"
                  ? "Requests and failures by hour"
                  : "Runs and failures by hour"
              }
              right={
                <Legend
                  series={[
                    { label: "ok", color: INK.quiet },
                    { label: "failed", color: INK.err },
                  ]}
                />
              }
            >
              <TimeChart
                signal="volume.hourly"
                className="min-h-36 flex-1"
                times={times}
                marks={marks}
                timeLabel={(at) => stampOf(at)}
                bars={[
                  { label: "failed", color: INK.err, values: slice(s.hours.err, range) },
                  {
                    label: "ok",
                    color: INK.quiet,
                    values: slice(
                      s.hours.n.map((n, i) => Math.max(0, n - (s.hours!.err[i] ?? 0))),
                      range,
                    ),
                  },
                ]}
              />
            </Panel>
          ) : null}
        </div>
      ) : null}

      {ready ? (
        <Board>
          {s.probes.length ? (
            <Panel
              title="Outside checks, hour by hour"
              right={`${probeSpan}h watched · ${s.outages.length} outages in 30d`}
            >
              <ul className="flex flex-col gap-1">
                <Capped items={s.probes} cap={48}>
                  {(p) => (
                    <li key={`${p.project}${p.target}`} className="text-3xs">
                      <div
                        className="flex justify-between gap-2"
                        data-signal="uptime.targets"
                        data-filled="true"
                      >
                        <span className="truncate">
                          {row ? "" : <span className="font-semibold">{p.project} </span>}
                          {p.target}
                        </span>
                        <span
                          className={cn(
                            "shrink-0",
                            p.up ? "text-muted-foreground" : "text-destructive",
                          )}
                        >
                          {ms(p.ms)} · {p.detail}
                        </span>
                      </div>
                      <Strip
                        signal="probes.hourly"
                        label={`${p.target} by hour`}
                        cells={slice(uptimeCells(p.fail, p.n), probeSpan)}
                      />
                    </li>
                  )}
                </Capped>
              </ul>
              {row?.report.uptime?.foundDown.map((f) => (
                <div
                  key={f.target}
                  data-signal="uptime.foundDown"
                  data-filled="true"
                  className="text-3xs text-destructive"
                >
                  {f.target}: already down when watching began, {stampOf(Date.parse(f.since))}
                  {f.until ? `, back ${stampOf(Date.parse(f.until))}` : ""} · {f.reason}
                </div>
              ))}
              {row?.report.retired.map((r) => (
                <div
                  key={r.address}
                  data-signal="retired"
                  data-filled="true"
                  className="text-3xs text-muted-foreground"
                >
                  Retired {r.address}: {r.why}
                </div>
              ))}
              {s.outages.length ? (
                <ul data-signal="outages" data-filled="true" className="text-3xs text-destructive">
                  {s.outages.slice(0, 6).map((o) => (
                    <li key={`${o.target}${o.start}`} className="truncate">
                      {stampOf(o.start)} {o.target} · {ms(o.seconds * 1000)} · {o.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </Panel>
          ) : null}

          {s.ops.length ? (
            <Panel title="Speed by operation" right="seen = last sample">
              <table
                data-signal="latency.ops"
                data-filled="true"
                className="w-full table-fixed text-3xs"
              >
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="w-1/3 text-left font-medium">Operation</th>
                    {["n", "p50", "p90", "p99", "max", "err", "seen"].map((h) => (
                      <th key={h} className="text-right font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {s.ops
                    .flatMap((o) => {
                      const w = o.windows[range === 24 ? "24h" : "7d"] ?? o.windows["7d"];
                      return w ? [{ ...o, w }] : [];
                    })
                    .toSorted((a, b) => (row ? 0 : b.w.n - a.w.n))
                    .slice(0, row ? 30 : 16)
                    .map((o) => (
                      <tr key={`${o.project}${o.source}${o.op}`} className="border-t border-border">
                        <td className="py-0.5 leading-tight [overflow-wrap:anywhere]">
                          {row ? "" : <span className="font-semibold">{o.project} </span>}
                          {o.op}
                        </td>
                        <td className="text-right text-muted-foreground">{count(o.w.n)}</td>
                        <td className="text-right">{ms(o.w.p50)}</td>
                        <td className="text-right">{ms(o.w.p90)}</td>
                        <td className="text-right">{ms(o.w.p99)}</td>
                        <td className="text-right text-muted-foreground">{ms(o.w.max)}</td>
                        <td
                          className={cn(
                            "text-right",
                            o.w.errorRate >= 0.01 ? "text-destructive" : "text-muted-foreground",
                          )}
                        >
                          {pct(o.w.errorRate)}
                        </td>
                        <td className="text-right text-muted-foreground">
                          {ago(Date.parse(o.lastAt), fleet.now)}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </Panel>
          ) : null}

          {hist ? (
            <Panel
              title="How long runs take, 7d"
              right={`${row ? "" : `${hist.project}: `}${hist.op}`}
            >
              <Columns
                signal="latency.histogram"
                className="h-24"
                values={hist.hist}
                labels={hist.hist.map((_, i) => (i % 3 === 0 ? ms(bins[i] ?? Infinity) : ""))}
              />
            </Panel>
          ) : null}

          {s.visits ? (
            <Panel
              title="Real visitors per day, 30d"
              right={
                <Legend
                  series={[
                    { label: "page loads", color: INK.one },
                    { label: "visits", color: INK.two },
                  ]}
                />
              }
            >
              <TimeChart
                signal="rum.daily"
                className="h-28"
                times={dayTimes}
                timeLabel={dayLabel}
                lines={[
                  { label: "page loads", color: INK.one, values: s.visits.loads },
                  { label: "visits", color: INK.two, values: s.visits.visits },
                ]}
              />
            </Panel>
          ) : null}

          {s.audience ? (
            <>
              <Panel title="Where visitors came from" right="visits, 30d">
                <BarList signal="rum.referrers" rows={s.audience.referrers} />
              </Panel>
              <Panel title="Pages people opened" right="loads, 30d">
                <BarList signal="rum.pages" rows={s.audience.pages} />
              </Panel>
              <Panel title="Visitor countries" right="loads, 30d">
                <BarList signal="rum.countries" rows={s.audience.countries} label={countryName} />
              </Panel>
              <Panel title="Devices, browsers, systems" right="loads, 30d">
                <BarList signal="rum.devices" rows={s.audience.devices} label={titleCase} />
                <BarList
                  signal="rum.browsers"
                  rows={s.audience.browsers}
                  limit={5}
                  color="var(--viz-2)"
                />
                <BarList
                  signal="rum.systems"
                  rows={s.audience.systems}
                  limit={5}
                  color="var(--viz-3)"
                />
              </Panel>
              <Panel title="Page speed real people got" right="30d">
                <table
                  data-signal="rum.vitals"
                  data-filled="true"
                  className="w-full table-fixed text-3xs"
                >
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="w-2/5 text-left font-medium">Site</th>
                      {["TTFB", "FCP", "LCP", "INP", "CLS"].map((h) => (
                        <th key={h} className="text-right font-medium">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {s.rum.slice(0, 10).map((r) => (
                      <tr key={r.host} className="border-t border-border">
                        <td className="truncate py-0.5">{r.host}</td>
                        <td className="text-right">{ms(r.vitals?.ttfb)}</td>
                        <td className="text-right">{ms(r.vitals?.fcp)}</td>
                        <td className="text-right">{ms(r.vitals?.lcp)}</td>
                        <td className="text-right">{ms(r.vitals?.inp)}</td>
                        <td className="text-right">{r.vitals?.cls ?? "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <table
                  data-signal="rum.speed"
                  data-filled="true"
                  className="w-full table-fixed text-3xs"
                >
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="w-2/5 text-left font-medium">Full page load</th>
                      {["p50", "p90", "p99"].map((h) => (
                        <th key={h} className="text-right font-medium">
                          {h}
                        </th>
                      ))}
                      <th className="w-1/4 text-right font-medium">p50 by day</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.rum.slice(0, 10).map((r) => (
                      <tr key={r.host} className="border-t border-border">
                        <td className="truncate py-0.5">{r.host}</td>
                        <td className="text-right">{ms(r.speed?.p50)}</td>
                        <td className="text-right">{ms(r.speed?.p90)}</td>
                        <td className="text-right">{ms(r.speed?.p99)}</td>
                        <td data-signal="rum.speedDaily" data-filled="true" className="pl-2">
                          <Spark className="h-3" color="var(--viz-1)" values={r.loadP50} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Panel>
            </>
          ) : null}

          {s.web ? (
            <>
              <Panel
                title="Edge traffic per day, 30d"
                right={
                  <Legend
                    series={[
                      { label: "requests", color: INK.one },
                      { label: "page views", color: INK.two },
                      { label: "unique IPs", color: INK.three },
                    ]}
                  />
                }
              >
                <TimeChart
                  signal="site.daily"
                  className="h-28"
                  times={dayTimes}
                  timeLabel={dayLabel}
                  lines={[
                    { label: "requests", color: INK.one, values: s.web.requests },
                    { label: "page views", color: INK.two, values: s.web.pageViews },
                    { label: "unique IPs", color: INK.three, values: s.web.uniques },
                  ]}
                />
              </Panel>
              <Panel title="Edge requests by hour, last 72h">
                <TimeChart
                  signal="site.hourly"
                  className="h-28"
                  times={s.web.hourly.times}
                  timeLabel={(at) => stampOf(at)}
                  lines={[
                    { label: "requests", color: INK.one, values: s.web.hourly.requests },
                    { label: "page views", color: INK.two, values: s.web.hourly.pageViews },
                    { label: "unique IPs", color: INK.three, values: s.web.hourly.uniques },
                  ]}
                />
              </Panel>
              <Panel
                title="Error responses per day, 30d"
                right={
                  <Legend
                    series={[
                      { label: "4xx", color: INK.warn },
                      { label: "5xx", color: INK.err },
                    ]}
                  />
                }
              >
                <TimeChart
                  signal="site.status"
                  className="h-24"
                  times={dayTimes}
                  timeLabel={dayLabel}
                  bars={[
                    { label: "5xx", color: INK.err, values: s.web.e5 },
                    { label: "4xx", color: INK.warn, values: s.web.e4 },
                  ]}
                />
              </Panel>
              <Panel
                title="Bandwidth per day, 30d"
                right={`${bytes(sum(s.web.bytes))} sent · ${pct(sum(s.web.cachedBytes) / Math.max(1, sum(s.web.bytes)))} from cache · ${count(sum(s.web.threats))} threats blocked`}
              >
                <TimeChart
                  signal="site.bytes"
                  className="h-24"
                  times={dayTimes}
                  timeLabel={dayLabel}
                  format={bytes}
                  bars={[
                    { label: "cached", color: INK.two, values: s.web.cachedBytes },
                    {
                      label: "from origin",
                      color: INK.quiet,
                      values: s.web.bytes.map((b, i) =>
                        Math.max(0, b - (s.web!.cachedBytes[i] ?? 0)),
                      ),
                    },
                  ]}
                />
                <Columns
                  signal="site.threats"
                  className="h-12"
                  values={s.web.threats}
                  labels={[]}
                  color="var(--warning)"
                />
              </Panel>
              <Panel title="Edge request countries" right="30d">
                <BarList signal="site.countries" rows={s.web.countries} label={countryName} />
              </Panel>
              <Panel title="Sites" right="7d requests · page views">
                <ul data-signal="site.list" data-filled="true" className="text-3xs">
                  <Capped
                    items={s.sites.toSorted(
                      (a, b) => sum(last(b.requests, 7)) - sum(last(a.requests, 7)),
                    )}
                    cap={40}
                  >
                    {(site) => (
                      <li
                        key={site.zone}
                        className="grid grid-cols-[minmax(0,1fr)_4rem_3rem_3rem] items-center gap-2 border-t border-border py-0.5"
                      >
                        <span className="truncate">{site.zone}</span>
                        <Spark className="h-3" values={site.requests} />
                        <span className="text-right">{count(sum(last(site.requests, 7)))}</span>
                        <span className="text-right text-muted-foreground">
                          {count(sum(last(site.pageViews, 7)))}
                        </span>
                      </li>
                    )}
                  </Capped>
                </ul>
              </Panel>
            </>
          ) : null}

          {s.edge ? (
            <>
              <Panel title="Requested paths at the edge" right="24h">
                <BarList signal="edge.paths" rows={s.edge.paths} />
              </Panel>
              <Panel title="Response status and cache" right="24h">
                <BarList signal="edge.status" rows={s.edge.status} label={statusLabel} limit={6} />
                <BarList
                  signal="edge.cache"
                  rows={s.edge.cache}
                  label={titleCase}
                  limit={5}
                  color="var(--viz-2)"
                />
              </Panel>
              <Panel title="Who hit the edge" right="24h, includes bots">
                <BarList
                  signal="edge.countries"
                  rows={s.edge.countries}
                  label={countryName}
                  limit={6}
                />
                <BarList
                  signal="edge.devices"
                  rows={s.edge.devices}
                  label={titleCase}
                  limit={3}
                  color="var(--viz-2)"
                />
                <BarList
                  signal="edge.browsers"
                  rows={s.edge.browsers}
                  limit={5}
                  color="var(--viz-3)"
                />
                <BarList signal="edge.systems" rows={s.edge.systems} limit={5} />
              </Panel>
            </>
          ) : null}

          {s.workers.length ? (
            <Panel title="Workers" right="7d · CPU p50/p99 · deploys 30d">
              <ul className="text-3xs">
                {s.workers
                  .filter((w) => sum(w.dayN) > 0 || row)
                  .toSorted((a, b) => sum(b.dayN) - sum(a.dayN))
                  .map((w) => (
                    <li
                      key={w.script}
                      data-signal="worker.list"
                      data-filled="true"
                      className="border-t border-border py-0.5"
                    >
                      <div className="flex justify-between gap-2">
                        <span className="truncate font-medium">{w.name}</span>
                        <span
                          className={cn(
                            "shrink-0",
                            sum(last(w.dayErr, 7)) ? "text-(--warn-text)" : "text-muted-foreground",
                          )}
                        >
                          {count(sum(last(w.dayN, 7)))} req · {count(sum(last(w.dayErr, 7)))} err ·{" "}
                          {count(w.subrequests)} sub
                        </span>
                      </div>
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 text-muted-foreground">
                        <span data-signal="worker.daily" data-filled="true">
                          <Spark className="h-3" values={w.dayN} errors={w.dayErr} />
                        </span>
                        <span data-signal="worker.meta" data-filled="true">
                          {ms(w.cpuP50)}/{ms(w.cpuP99)} · {w.deploys.length} deploys ·{" "}
                          {w.observability ? "logs on" : "logs off"}
                          {w.logpush ? " · logpush" : ""}
                        </span>
                      </div>
                    </li>
                  ))}
              </ul>
            </Panel>
          ) : null}

          <Panel title="Shipping, 30d" right={`${count(sum(s.commits))} commits`}>
            <Note>Commits per day</Note>
            <Columns signal="commits.daily" className="h-14" values={s.commits} labels={[]} />
            <Note>
              Trunk checks per day: {count(sum(s.checks.passed))} passed,{" "}
              {count(sum(s.checks.failed))} failed
            </Note>
            <TimeChart
              signal="checks.daily"
              className="h-16"
              times={dayTimes}
              timeLabel={dayLabel}
              bars={[
                { label: "failed", color: INK.err, values: s.checks.failed },
                { label: "passed", color: INK.quiet, values: s.checks.passed },
              ]}
            />
            {s.deploys.length ? (
              <ul data-signal="deploy.history" data-filled="true" className="text-3xs">
                {s.deploys.slice(0, 6).map((d) => (
                  <li
                    key={`${d.project}${d.at}${d.version}`}
                    className="flex justify-between gap-2 border-t border-border"
                  >
                    <span className="truncate">
                      {row ? "" : <span className="font-semibold">{d.project} </span>}
                      {d.version} · {d.how}
                    </span>
                    <span className="shrink-0 text-muted-foreground">{stampOf(d.at)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Panel>

          {sum(s.jobs.ok) + sum(s.jobs.failed) > 0 ? (
            <Panel
              title="Builds and test jobs, 30d"
              right={`${count(sum(s.jobs.minutes))} machine minutes`}
            >
              <TimeChart
                signal="jobs.daily"
                className="h-20"
                times={dayTimes}
                timeLabel={dayLabel}
                bars={[
                  { label: "failed", color: INK.err, values: s.jobs.failed },
                  { label: "ok", color: INK.quiet, values: s.jobs.ok },
                ]}
              />
              <BarList signal="jobs.hosts" rows={s.jobs.hosts} limit={5} />
            </Panel>
          ) : null}

          {sum(s.agents.n) > 0 ? (
            <Panel title="Agent tasks routed, 30d" right={`${count(sum(s.agents.n))} tasks`}>
              <Columns signal="agent.daily" className="h-14" values={s.agents.n} labels={[]} />
              <BarList signal="agent.models" rows={s.agents.models} limit={6} />
            </Panel>
          ) : null}

          {s.spend.length ? (
            <Panel
              title="Agent spend per day, 30d"
              right={
                <span data-signal="spend.tokens" data-filled="true">
                  {count(sum(s.spend.flatMap((p) => p.tokens)))} tokens · list price
                </span>
              }
            >
              {s.spend.map((p) => (
                <div
                  key={p.provider}
                  data-signal="spend.daily"
                  data-filled="true"
                  className="grid grid-cols-[5rem_minmax(0,1fr)_3.5rem] items-center gap-2 text-3xs"
                >
                  <span className="truncate">{p.provider}</span>
                  <Spark className="h-4" color="var(--viz-3)" values={p.usd} />
                  <span className="text-right">{usd(sum(p.usd))}</span>
                </div>
              ))}
            </Panel>
          ) : null}

          {s.errors.length ? (
            <Panel title="Failures by kind" right="7d">
              <BarList signal="errors.kinds" rows={s.errors} color="var(--destructive)" />
            </Panel>
          ) : null}
          {s.usage.length ? (
            <Panel title="What ran, by count" right="7d">
              <BarList signal="usage.counts" rows={s.usage} limit={12} />
            </Panel>
          ) : null}

          {s.events.length ? (
            <Panel title="Recent events">
              <ul data-signal="events.recent" data-filled="true" className="text-3xs">
                {s.events.slice(0, 24).map((e) => (
                  <li
                    key={`${e.project}${e.at}${e.text}`}
                    className="flex gap-1.5 border-t border-border py-0.5"
                  >
                    <span className="w-7 shrink-0 text-muted-foreground">
                      {ago(e.at, fleet.now)}
                    </span>
                    <span className={cn("min-w-0 truncate", e.bad && "text-destructive")}>
                      {row ? "" : <span className="font-semibold">{e.project} </span>}
                      {e.text}
                    </span>
                    <span className="ml-auto shrink-0 text-muted-foreground">
                      {e.kind === "check" || e.kind === "job" ? ms(e.ms) : hourOf(e.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          {s.missing.length ? (
            <Panel title="Not collected for this project">
              <ul data-signal="missing" data-filled="true" className="text-3xs">
                {s.missing.map((m) => (
                  <li key={`${m.what}${m.why}`} className="border-t border-border py-0.5">
                    <span className="font-semibold">{titleCase(m.what)}</span>{" "}
                    <span className="text-muted-foreground">{m.why}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}
        </Board>
      ) : null}
    </div>
  );
}
