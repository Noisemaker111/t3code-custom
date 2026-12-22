// The list of machines, and the block each one gets on the wall: cores, memory, graphics, disk and
// its last minutes.
import { cn } from "../../../lib/utils";
import { Dot, Panel, TONE_TEXT } from "../telemetry/bits";
import { INK, Legend, Spark, TimeChart } from "../telemetry/charts";
import { count, timeOf } from "../telemetry/format";
import { Facts, GroupHead, Meter, Tip } from "../wall/parts";
import { gb, guardOf, isOwned, placeName, placeTone, ramRatio } from "./model";
import type { ComputeSection, Place } from "./types";

const COLS = "grid grid-cols-[minmax(0,1fr)_4.5rem_2.5rem_2.5rem_2.5rem] items-center gap-x-2 px-3";
const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : `${Math.round(v)}%`;

export function MachineList({
  data,
  selected,
  onSelect,
}: {
  data: ComputeSection;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const offline = data.places.filter((p) => !p.online).length;
  const groups = [
    ["Yours", data.places.filter(isOwned)],
    ["Rented by the job", data.places.filter((p) => !isOwned(p))],
  ] as const;
  return (
    <div
      data-signal="compute.places"
      data-filled={data.places.length ? "true" : "false"}
      className="pb-4"
    >
      <div
        className={cn(
          COLS,
          "sticky top-0 z-10 h-6 border-b border-border bg-background text-3xs text-muted-foreground",
        )}
      >
        <span>Machine</span>
        <span>Processor</span>
        <span className="text-right">cpu</span>
        <span className="text-right">ram</span>
        <span className="text-right">temp</span>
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
        <span>All machines</span>
        <span className="text-2xs font-normal text-muted-foreground">
          {data.places.length - offline} up · {offline} offline
        </span>
      </button>
      {groups.map(([title, places]) =>
        places.length ? (
          <div key={title}>
            <GroupHead>
              {title} · {places.length}
            </GroupHead>
            {places.map((p) => {
              const tone = placeTone(data, p);
              const off = data.routing?.disabled.includes(p.id);
              const ram = ramRatio(p);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelect(p.id)}
                  aria-current={selected === p.id}
                  className={cn(
                    "w-full cursor-pointer py-1 text-left text-2xs hover:bg-muted",
                    selected === p.id && "bg-accent",
                  )}
                >
                  <span className={COLS}>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Dot tone={tone} />
                      <span className={cn("truncate font-medium", tone === "err" && TONE_TEXT.err)}>
                        {placeName(p)}
                      </span>
                      {off ? (
                        <span className="text-3xs text-muted-foreground">no new work</span>
                      ) : null}
                    </span>
                    <Spark values={p.history.cpu} />
                    <span className="text-right">{p.online ? percent(p.cpuPct) : "–"}</span>
                    <span className="text-right">
                      {p.online && ram !== null ? percent(ram * 100) : "–"}
                    </span>
                    <span className="text-right text-muted-foreground">
                      {(p.cpuTempC ?? p.gpuTempC ?? null) ? `${p.cpuTempC ?? p.gpuTempC}°` : "–"}
                    </span>
                  </span>
                  <span className="block truncate px-3 pl-6 text-3xs text-muted-foreground">
                    {[p.statusDetail, p.billingSummary].filter(Boolean).join(" · ")}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null,
      )}
    </div>
  );
}

/** One upright bar per thread, only where the machine reports them one by one. */
function Cores({ values }: { values: ReadonlyArray<number> }) {
  return (
    <span data-signal="compute.cores" data-filled="true" className="flex h-8 items-end gap-px">
      {values.map((v, i) => (
        <Tip
          // oxlint-disable-next-line react/no-array-index-key -- a bar is its thread number
          key={i}
          text={`Thread ${i + 1}: ${Math.round(v)}%`}
        >
          <span className="flex h-full min-w-0 flex-1 items-end bg-(--viz-fill)">
            <span
              className="block w-full bg-(--viz-1)"
              style={{ height: `${Math.max(0, Math.min(100, v))}%` }}
            />
          </span>
        </Tip>
      ))}
    </span>
  );
}

function Level({
  label,
  ratio,
  detail,
  warn,
}: {
  label: string;
  ratio: number | null;
  detail: string;
  warn?: boolean;
}) {
  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-2 text-3xs">
      <span className="text-muted-foreground">{label}</span>
      <Meter ratio={ratio} tone={warn ? "warn" : "ok"} />
      <span className={cn("text-right", warn && TONE_TEXT.warn)}>{detail}</span>
    </div>
  );
}

export function MachinePanel({
  data,
  place,
  onSelect,
  tall = false,
}: {
  data: ComputeSection;
  place: Place;
  onSelect?: ((id: string) => void) | undefined;
  tall?: boolean;
}) {
  const guard = guardOf(data, place);
  const ram = ramRatio(place);
  const h = place.history;
  const jobs = data.processes.filter((p) => hostMatches(p.hostId, place));
  return (
    <Panel
      title={placeName(place)}
      right={
        <Tip text={place.cpuModel}>
          <span>
            {[
              place.cpuModel ?? place.platform,
              place.cpuCoresTotal ? `${place.cpuCoresTotal} threads` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Tip>
      }
    >
      <button
        type="button"
        onClick={() => onSelect?.(place.id)}
        disabled={!onSelect}
        className={cn("text-left text-3xs", onSelect && "cursor-pointer hover:underline")}
      >
        <span className={TONE_TEXT[place.online ? "none" : "err"]}>
          {place.statusDetail || place.status}
        </span>
      </button>
      <div data-signal="compute.load" data-filled="true" className="flex flex-col gap-0.5">
        <Level
          label="Processor"
          ratio={place.cpuPct / 100}
          warn={Boolean(guard && place.cpuPct > guard.cpuCapPct)}
          detail={`${percent(place.cpuPct)} · ${count(place.cpuCoresInUse)} of ${place.cpuCoresTotal} busy${place.cpuCoresHeldForOwner ? ` · ${place.cpuCoresHeldForOwner} held` : ""}${guard ? ` · cap ${guard.cpuCapPct}%` : ""}${place.cpuTempC ? ` · ${place.cpuTempC}°C` : ""}`}
        />
        <Level
          label="Memory"
          ratio={ram}
          warn={Boolean(guard && ram !== null && ram * 100 > guard.ramCapPct)}
          detail={`${gb(place.ramInUseGb)} of ${gb(place.ramTotalGb)}${place.ramHeldForOwnerGb ? ` · ${gb(place.ramHeldForOwnerGb)} held` : ""}${guard ? ` · cap ${guard.ramCapPct}%` : ""}`}
        />
        {place.gpuName ? (
          <>
            <Level
              label="Graphics"
              ratio={(place.gpuUtilPct ?? 0) / 100}
              detail={`${percent(place.gpuUtilPct)} · ${place.gpuName}${place.gpuTempC ? ` · ${place.gpuTempC}°C` : ""}`}
            />
            <Level
              label="Video RAM"
              ratio={place.vramTotalGb ? (place.vramInUseGb ?? 0) / place.vramTotalGb : null}
              detail={`${gb(place.vramInUseGb)} of ${gb(place.vramTotalGb)}${place.vramHeldForOwnerGb ? ` · ${gb(place.vramHeldForOwnerGb)} held` : ""}`}
            />
          </>
        ) : null}
        {place.diskFreeGb !== null && place.diskFreeGb !== undefined ? (
          <Level
            label="Disk"
            ratio={place.diskTotalGb ? 1 - place.diskFreeGb / place.diskTotalGb : null}
            warn={place.diskFreeGb < 40}
            detail={`${gb(place.diskFreeGb)} free${place.diskTotalGb ? ` of ${gb(place.diskTotalGb)}` : ""}`}
          />
        ) : null}
      </div>
      {place.coreUtilPct?.length ? <Cores values={place.coreUtilPct} /> : null}
      {h.ts.length > 2 && isOwned(place) ? (
        <>
          <TimeChart
            signal="compute.history"
            className={tall ? "h-40" : "h-20"}
            times={h.ts}
            timeLabel={(at) => timeOf(at)}
            format={(v) => `${Math.round(v)}%`}
            lines={[
              { label: "processor", color: INK.one, values: h.cpu },
              { label: "memory", color: INK.two, values: h.ram },
              ...(h.gpu.some((v) => v !== null)
                ? [{ label: "graphics", color: INK.three, values: h.gpu }]
                : []),
            ]}
          />
          <Legend
            series={[
              { label: "processor", color: INK.one },
              { label: "memory", color: INK.two },
              ...(h.gpu.some((v) => v !== null) ? [{ label: "graphics", color: INK.three }] : []),
            ]}
          />
          {tall && (h.cpuTemp.some((v) => v !== null) || h.gpuTemp.some((v) => v !== null)) ? (
            <TimeChart
              signal="compute.temps"
              className="h-24"
              times={h.ts}
              timeLabel={(at) => timeOf(at)}
              format={(v) => `${Math.round(v)}°C`}
              lines={[
                { label: "processor", color: INK.one, values: h.cpuTemp },
                { label: "graphics", color: INK.three, values: h.gpuTemp },
              ]}
            />
          ) : null}
        </>
      ) : null}
      {jobs.length ? (
        <ul data-signal="compute.processes" data-filled="true" className="text-3xs">
          {jobs.slice(0, tall ? 20 : 4).map((p) => (
            <Tip key={p.group} text={p.sampleCmd}>
              <li className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] gap-2 border-t border-border">
                <span className="truncate">
                  {p.group}
                  {p.count > 1 ? <span className="text-muted-foreground"> ×{p.count}</span> : null}
                </span>
                <span className="text-right">{p.cores} cores</span>
                <span className="text-right text-muted-foreground">{gb(p.ramGb)}</span>
              </li>
            </Tip>
          ))}
        </ul>
      ) : null}
      {tall && place.capabilities ? (
        <Facts
          signal="compute.capabilities"
          items={[
            ["System", place.platform ?? place.capabilities.os ?? "–"],
            [
              "Speed",
              `${count(place.capabilities.singleMips)} one core · ${count(place.capabilities.allMips)} all`,
            ],
            [
              "Disk speed",
              `${count(place.capabilities.diskWriteMBs)} MB/s write · ${count(place.capabilities.diskReadMBs)} MB/s read · ${count(place.capabilities.fsyncPerS)} syncs/s`,
            ],
            [
              "Tools",
              Object.entries(place.capabilities.tools ?? {})
                .filter(([, v]) => v)
                .map(([name, v]) => `${name} ${v}`)
                .join(", ") || "–",
            ],
            [
              "Warm repos",
              (place.warmRepos ?? place.capabilities.warmRepos ?? []).join(", ") || "none",
            ],
            ...(place.wakeP99Ms !== null && place.wakeP99Ms !== undefined
              ? [["Timer wake p99", `${place.wakeP99Ms} ms`] as const]
              : []),
            ...(place.diskModel ? [["Disk", place.diskModel] as const] : []),
            ["Measured", place.capabilities.probedAt?.slice(0, 10) ?? "–"],
          ]}
        />
      ) : null}
    </Panel>
  );
}

function hostMatches(hostId: string, place: Place): boolean {
  return (
    hostId === place.id || (place.fleetNodeId !== undefined && hostId.includes(place.fleetNodeId))
  );
}
