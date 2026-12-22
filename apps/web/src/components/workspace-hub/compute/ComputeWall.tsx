// The Compute wall (every machine at once) and one machine's full detail.
import { useDeferredValue } from "react";

import { Board, Figure, Panel } from "../telemetry/bits";
import { BarList, INK, Legend, Note, Spark, TimeChart } from "../telemetry/charts";
import { ago, count, dayKey, ms, stampOf, sum, usd } from "../telemetry/format";
import { Clamp, DataTable, Facts, Flags, type Column, type Flag } from "../wall/parts";
import { Caps, Routing } from "./Controls";
import { Jobs, Timeline } from "./Jobs";
import { MachinePanel } from "./Machines";
import { gb, guardKey, hostName, isOwned, isPoolJob, placeName } from "./model";
import type { ComputeSection, FleetNode, Place, QueueJob } from "./types";

const percent = (v: number | null) => (v === null ? "–" : `${Math.round(v * 100)}%`);
const hours = (v: number) => `${v >= 10 ? Math.round(v) : Math.round(v * 100) / 100}h`;

interface Props {
  data: ComputeSection;
  now: number;
  onChanged: () => void;
  onSelect: (id: string) => void;
}

export function ComputeWall({ data, now, onChanged, onSelect, flags }: Props & { flags: Flag[] }) {
  const ready = useDeferredValue(true, false);
  const owned = data.places.filter((p) => isOwned(p) && p.online);
  const cores = sum(owned.map((p) => p.cpuCoresTotal));
  const busy = sum(owned.map((p) => (p.cpuPct / 100) * p.cpuCoresTotal));
  const ram = sum(owned.map((p) => p.ramTotalGb));
  const ramUsed = sum(owned.map((p) => p.ramInUseGb));
  const card = owned.find((p) => p.gpuName);
  const temps = owned.flatMap((p) => (p.cpuTempC ? [p.cpuTempC] : []));
  const trends = data.trends;
  return (
    <div className="@container">
      <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2">
        <h2 className="text-base font-semibold tracking-tight">All machines</h2>
        <span className="text-2xs text-muted-foreground">
          {owned.length} of yours up · {data.places.filter((p) => !isOwned(p)).length} rented by the
          job
        </span>
      </div>
      <Flags flags={flags} />
      <div
        data-signal="compute.figures"
        data-filled="true"
        className="grid grid-cols-3 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-5 @7xl:grid-cols-10"
      >
        <Figure label="Threads busy" value={`${Math.round(busy * 10) / 10}`} sub={`of ${cores}`} />
        <Figure label="Processor" value={percent(cores ? busy / cores : null)} />
        <Figure label="Memory used" value={gb(ramUsed)} sub={`of ${gb(ram)}`} />
        <Figure
          label="Graphics"
          value={card?.gpuUtilPct == null ? "–" : `${card.gpuUtilPct}%`}
          sub={card ? `${gb(card.vramInUseGb)} of ${gb(card.vramTotalGb)}` : "no card up"}
        />
        <Figure
          label="Hottest chip"
          value={temps.length ? `${Math.max(...temps)}°C` : "–"}
          sub={card?.gpuTempC ? `card ${card.gpuTempC}°C` : undefined}
        />
        <Figure
          label="Running"
          value={count(data.running.filter(isPoolJob).length)}
          sub={`${count(data.running.length)} with servers`}
        />
        <Figure
          label="Queued"
          value={count(data.queue.summary.queued)}
          sub={`${count(data.queue.summary.running)} running from it`}
        />
        <Figure label="Jobs, 30d" value={count(trends?.totalJobs30d)} />
        <Figure label="Job hours, 30d" value={trends ? hours(trends.totalHours30d) : "–"} />
        <Figure
          label="Pool snapshot"
          value={data.snapshotAt ? `${ago(data.snapshotAt, now)} ago` : "–"}
          tone={data.live ? "ok" : "err"}
        />
      </div>

      {ready ? (
        <Board>
          {data.places.filter(isOwned).map((p) => (
            <MachinePanel key={p.id} data={data} place={p} onSelect={onSelect} />
          ))}
        </Board>
      ) : null}
      {ready ? <Jobs data={data} host={null} now={now} onChanged={onChanged} /> : null}
      {ready ? <Timeline data={data} now={now} host={null} /> : null}
      {ready ? (
        <Board>
          <Cloud data={data} now={now} onSelect={onSelect} />
          <Routing data={data} onChanged={onChanged} />
          <Caps data={data} onChanged={onChanged} />
          <Totals data={data} />
          <History data={data} />
          <Queue jobs={data.queue.jobs} />
          <Billed data={data} />
        </Board>
      ) : null}
    </div>
  );
}

const CLOUD_PLACE_COLUMNS: ReadonlyArray<Column<Place>> = [
  {
    head: "Place",
    cell: (p) => (
      <>
        {p.label}
        <span className="block text-muted-foreground">
          {p.statusDetail || p.status}
          {p.missingToolchains?.length ? ` · missing ${p.missingToolchains.join(", ")}` : ""}
        </span>
      </>
    ),
  },
  { head: "Left", num: true, cell: (p) => p.billingSummary || "–" },
  { head: "Threads", num: true, cell: (p) => count(p.cpuCoresTotal) },
  { head: "Memory", num: true, cell: (p) => gb(p.ramTotalGb) },
  { head: "Card", num: true, cell: (p) => p.gpuName ?? "–" },
];

const EXPIRING_COLUMNS: ReadonlyArray<Column<ComputeSection["expiring"][number]>> = [
  {
    head: "Balance",
    cell: (e) => (
      <>
        {e.label}
        <span className="block text-muted-foreground">
          {e.deadlineNote}
          {e.floor ? ` · keep $${e.floor}` : ""}
        </span>
      </>
    ),
  },
  { head: "Left", num: true, cell: (e) => `${count(e.remaining)} ${e.unit}` },
  {
    head: "Lapses",
    num: true,
    cell: (e) => (e.daysLeft === undefined ? "–" : `${e.daysLeft}d`),
  },
  { head: "Used, 7d", num: true, cell: (e) => count(e.used7d) },
  {
    head: "A day",
    num: true,
    cell: (e) => `${count(e.actualPerDay)} of ${count(e.needPerDay)}`,
  },
  {
    head: "7d",
    width: "w-14",
    cell: (e) => <Spark className="h-3" values={e.dailyActual ?? []} />,
  },
];

const COLAB_COLUMNS: ReadonlyArray<Column<ComputeSection["colab"][number], number>> = [
  {
    head: "Session",
    cell: (c) => (
      <>
        {c.name}
        {c.activeJobCmd ? <Clamp mono text={c.activeJobCmd} /> : null}
      </>
    ),
  },
  { head: "Chip", num: true, cell: (c) => `${c.tier} · ${c.shape.toLowerCase()}` },
  { head: "State", num: true, cell: (c) => (c.busy ? (c.busyBy ?? "busy") : "free") },
  { head: "Burned", num: true, cell: (c) => c.cuBurned ?? "–" },
  {
    head: "Since",
    num: true,
    cell: (c, now) => (c.startedAt ? ago(Date.parse(c.startedAt), now) : "–"),
  },
];

const LEASE_COLUMNS: ReadonlyArray<Column<ComputeSection["gpuLeases"][number]>> = [
  {
    head: "Lease",
    cell: (l) =>
      Object.entries(l)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(" · "),
  },
];

function Cloud({
  data,
  now,
  onSelect,
}: {
  data: ComputeSection;
  now: number;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <Panel title="Rented by the job">
        <DataTable
          signal="compute.cloud"
          rows={data.places.filter((p) => !isOwned(p))}
          rowKey={(p) => p.id}
          onRow={(p) => onSelect(p.id)}
          columns={CLOUD_PLACE_COLUMNS}
        />
        {data.cloud ? (
          <Facts
            signal="compute.cloudSummary"
            items={Object.entries(data.cloud)
              .filter(([, v]) => v !== null)
              .map(([k, v]) => [CLOUD[k] ?? k, count(v)] as const)}
          />
        ) : null}
      </Panel>
      {data.expiring.length ? (
        <Panel title="Prepaid, and when it lapses">
          <DataTable
            signal="compute.expiring"
            rows={data.expiring}
            rowKey={(e) => e.id}
            columns={EXPIRING_COLUMNS}
          />
        </Panel>
      ) : null}
      {data.colab.length ? (
        <Panel title="Colab sessions">
          <DataTable
            signal="compute.colab"
            rows={data.colab}
            rowKey={(c) => c.name}
            columns={COLAB_COLUMNS}
            context={now}
          />
        </Panel>
      ) : null}
      {data.gpuLeases.length ? (
        <Panel title="Graphics cards on loan">
          <DataTable
            signal="compute.leases"
            rows={data.gpuLeases}
            rowKey={(_, i) => String(i)}
            columns={LEASE_COLUMNS}
          />
        </Panel>
      ) : null}
    </>
  );
}

const CLOUD: Record<string, string> = {
  boatPlanH: "Boat plan hours",
  boatPackH: "Boat pack hours",
  boatWarmCount: "Boat warm",
  boatStartsLeftToday: "Boat starts left today",
  colabCuRemaining: "Colab units",
  colabBurnPerDay: "Colab units a day",
  colabForecastLapse: "Colab units forecast to lapse",
  gcpCreditUsd: "Google credit, $",
};

type PoolResources = NonNullable<ComputeSection["resources"]>;
const segmentCell = (resource: PoolResources["cpu"], id: string, format: (v: number) => string) => {
  const s = resource.segments.find((x) => x.placeId === id);
  return s ? `${format(s.inUse)} of ${format(s.inUse + s.free + s.heldForOwner)}` : "–";
};

const TOTAL_COLUMNS: ReadonlyArray<Column<[string, string], PoolResources>> = [
  { head: "Machine", cell: ([, label]) => label },
  { head: "Threads", num: true, cell: ([id], r) => segmentCell(r.cpu, id, count) },
  { head: "Memory", num: true, cell: ([id], r) => segmentCell(r.ram, id, gb) },
  { head: "Video RAM", num: true, cell: ([id], r) => segmentCell(r.vram, id, gb) },
];

/** What the whole pool holds, machine by machine. */
function Totals({ data }: { data: ComputeSection }) {
  const r = data.resources;
  if (!r) return null;
  const rows = [
    ["Threads", r.cpu, (v: number) => count(v)],
    ["Memory", r.ram, gb],
    ["Video RAM", r.vram, gb],
  ] as const;
  const ids = [
    ...new Map(rows.flatMap(([, res]) => res.segments.map((s) => [s.placeId, s.label]))),
  ];
  return (
    <Panel title="In use of what the pool has">
      <DataTable
        signal="compute.totals"
        cap={12}
        rows={ids}
        rowKey={([id]) => id}
        columns={TOTAL_COLUMNS}
        context={r}
      />
      <Facts
        items={rows.map(
          ([head, res, format]) =>
            [
              head,
              `${format(res.inUse)} used · ${format(res.free)} free · ${format(res.heldForOwner)} held of ${format(res.total)}`,
            ] as const,
        )}
      />
    </Panel>
  );
}

const COMMAND_COLUMNS: ReadonlyArray<
  Column<NonNullable<ComputeSection["trends"]>["topCommands"][number]>
> = [
  {
    head: "Repo · command",
    cell: (c) => <Clamp mono text={`${c.repo} · ${c.sig}`} />,
  },
  { head: "On", num: true, cell: (c) => hostName(c.placeClass) },
  { head: "Runs", num: true, cell: (c) => count(c.runs) },
  { head: "p50", num: true, cell: (c) => ms(c.p50Ms) },
  { head: "p90", num: true, cell: (c) => ms(c.p90Ms) },
  { head: "p99", num: true, cell: (c) => ms(c.p99Ms) },
  { head: "Last", num: true, cell: (c) => ms(c.lastMs) },
  {
    head: "Recent",
    width: "w-14",
    cell: (c) => <Spark className="h-3" values={c.recentMs} />,
  },
];

const QUEUE_COLUMNS: ReadonlyArray<Column<QueueJob>> = [
  {
    head: "Job",
    cell: (j) => (
      <>
        <Clamp mono text={j.cmd} />
        <span className="block text-muted-foreground">
          {[
            j.repo?.split("/").at(-1),
            j.assignedNodeLabel,
            j.priority,
            j.needs
              ? Object.entries(j.needs)
                  .map(([k, v]) => `${k} ${v}`)
                  .join(" ")
              : null,
            j.requestedBy ? `asked by ${j.requestedBy}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {j.lastError || j.waitingReason ? (
          <span className="block text-destructive">{j.lastError ?? j.waitingReason}</span>
        ) : null}
      </>
    ),
  },
  {
    head: "State",
    num: true,
    tone: (j) => (j.status === "failed" ? "err" : "none"),
    cell: (j) => `${j.status}${j.exitCode ? ` · exit ${j.exitCode}` : ""}`,
  },
  { head: "Tries", num: true, cell: (j) => `${j.attempts ?? 0} of ${j.maxRetries ?? 0}` },
  {
    head: "Made",
    num: true,
    cell: (j) => (j.createdAt ? stampOf(Date.parse(j.createdAt)) : "–"),
  },
  {
    head: "Took",
    num: true,
    cell: (j) =>
      j.startedAt && j.finishedAt ? ms(Date.parse(j.finishedAt) - Date.parse(j.startedAt)) : "–",
  },
];

const BILLED_COLUMNS: ReadonlyArray<Column<ComputeSection["recent"][number]>> = [
  {
    head: "Job",
    cell: (j) => <Clamp mono text={`${j.repo ?? "pool"} · ${j.cmd}`} />,
  },
  { head: "On", num: true, cell: (j) => hostName(j.place) },
  { head: "Ran", num: true, cell: (j) => ms(j.wallMs) },
  { head: "Billed", num: true, cell: (j) => ms(j.billedMs) },
  {
    head: "Cost",
    num: true,
    cell: (j) =>
      [j.usd ? `$${j.usd}` : null, j.cu ? `${j.cu} CU` : null, j.planH ? `${j.planH} plan h` : null]
        .filter(Boolean)
        .join(" · ") || usd(0),
  },
  {
    head: "Exit",
    num: true,
    tone: (j) => (j.exitCode ? "err" : "none"),
    cell: (j) => j.exitCode ?? "–",
  },
  { head: "When", num: true, cell: (j) => (j.ts ? stampOf(Date.parse(j.ts)) : "–") },
];

function History({ data }: { data: ComputeSection }) {
  const t = data.trends;
  if (!t) return null;
  const times = t.days.map((d) => Date.parse(`${d.day}T12:00:00Z`));
  const label = (at: number) => dayKey(new Date(at).toISOString().slice(0, 10));
  return (
    <>
      <Panel
        title="Job hours and jobs per day, 30d"
        right={<Legend series={[{ label: "hours", color: INK.one }]} />}
      >
        <TimeChart
          signal="compute.hoursDaily"
          className="h-24"
          times={times}
          timeLabel={label}
          format={hours}
          bars={[{ label: "hours", color: INK.one, values: t.days.map((d) => d.totalHours) }]}
        />
        <Note>Jobs per day</Note>
        <TimeChart
          signal="compute.jobsDaily"
          className="h-20"
          times={times}
          timeLabel={label}
          bars={[{ label: "jobs", color: INK.quiet, values: t.days.map((d) => d.jobs) }]}
        />
      </Panel>
      <Panel title="Where the hours went, 30d">
        <Note>By machine</Note>
        <BarList
          signal="compute.byPlace"
          rows={t.byPlaceTotals.map(
            (p) => [`${hostName(p.place)} · ${count(p.jobs)} jobs`, p.hours] as const,
          )}
          format={hours}
        />
        <Note>By project</Note>
        <BarList
          signal="compute.byProject"
          rows={t.byProjectTotals.map(
            (p) => [`${p.project} · ${count(p.jobs)} jobs`, p.hours] as const,
          )}
          format={hours}
          color="var(--viz-2)"
        />
      </Panel>
      <Panel title="Commands run most, 30d">
        <DataTable
          signal="compute.commands"
          rows={t.topCommands}
          rowKey={(c) => `${c.repo}${c.sig}${c.placeClass}`}
          columns={COMMAND_COLUMNS}
        />
      </Panel>
    </>
  );
}

function Queue({ jobs }: { jobs: QueueJob[] }) {
  const newest = jobs.toSorted(
    (a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""),
  );
  return (
    <Panel title="Queue" right={`${count(jobs.length)} kept`}>
      <DataTable
        signal="compute.queue"
        rows={newest}
        rowKey={(j) => j.id}
        cap={8}
        empty="The queue is empty."
        columns={QUEUE_COLUMNS}
      />
    </Panel>
  );
}

function Billed({ data }: { data: ComputeSection }) {
  return (
    <Panel title="What finished jobs cost">
      <DataTable
        signal="compute.billed"
        rows={data.recent}
        rowKey={(j) => j.id}
        cap={8}
        columns={BILLED_COLUMNS}
      />
    </Panel>
  );
}

const words = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/Gb\b/, "GB")
    .replace(/^./, (c) => c.toUpperCase());

function show(value: unknown): string {
  if (value === null || value === undefined || value === "") return "–";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value))
    return value.length
      ? value
          .map((v) => (typeof v === "object" ? Object.values(v as object).join(" ") : String(v)))
          .join(", ")
      : "none";
  if (typeof value === "object")
    return Object.entries(value)
      .map(([k, v]) => `${k} ${show(v)}`)
      .join(", ");
  return String(value);
}

const facts = (record: object | null | undefined) =>
  Object.entries(record ?? {}).map(([k, v]) => [words(k), show(v)] as const);

function Worker({ node }: { node: FleetNode }) {
  return (
    <>
      <Panel title="Hardware" right={node.label}>
        <Facts
          signal="compute.hardware"
          items={[
            ["Online", node.online ? "yes" : "no", node.online ? "ok" : "err"],
            ...(node.connectedAt
              ? [["Connected", stampOf(Date.parse(node.connectedAt))] as const]
              : []),
            ...(node.lastSeenAt
              ? [["Last seen", stampOf(Date.parse(node.lastSeenAt))] as const]
              : []),
            ...facts(node.hardware),
          ]}
        />
      </Panel>
      {node.telemetry ? (
        <Panel title="Reported now">
          <Facts signal="compute.telemetry" items={facts(node.telemetry)} />
        </Panel>
      ) : null}
      <Panel title="What it may be given">
        <Facts
          signal="compute.limits"
          items={[...facts(node.limits), ["Can do", show(node.caps)]]}
        />
        {node.envVerify ? (
          <Facts
            items={[
              [
                "Environment check",
                node.envVerify.ok
                  ? `${node.envVerify.passed} of ${node.envVerify.total} passed`
                  : (node.envVerify.reason ?? `failed: ${node.envVerify.failed.join(", ")}`),
                node.envVerify.ok ? "ok" : "warn",
              ],
            ]}
          />
        ) : null}
        <Facts items={facts(node.capabilities)} />
      </Panel>
      {node.facts ? (
        <Panel title="Installed">
          <Facts signal="compute.facts" items={facts(node.facts)} />
        </Panel>
      ) : null}
    </>
  );
}

export function MachineDetail({ data, place, now, onChanged, onSelect }: Props & { place: Place }) {
  const node = data.nodes.find((n) => n.id === place.fleetNodeId);
  const name = placeName(place);
  const key = guardKey(place);
  return (
    <div className="@container">
      <Board>
        <MachinePanel data={data} place={place} tall />
        {node ? <Worker node={node} /> : null}
        {key ? <Caps data={data} only={key} onChanged={onChanged} /> : null}
        {!isOwned(place) ? <Cloud data={data} now={now} onSelect={onSelect} /> : null}
      </Board>
      <Jobs data={data} host={name} now={now} onChanged={onChanged} />
      <Timeline data={data} now={now} host={name} />
    </div>
  );
}
