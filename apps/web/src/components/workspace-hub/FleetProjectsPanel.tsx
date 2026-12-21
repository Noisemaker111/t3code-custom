import { useEffect, useState } from "react";
import { HubBadge, HubKpiCard, HubPanel, type HubTone } from "./ui";
import { fmtCompact, fmtDetroit, hubGet, hubPeek, type FleetProjectsResponse } from "./hubApi";

// Every project's own telemetry: events each repo emits into the local fleet store
// (tokens-and-context tools/telemetry), git and door from the collector summary, and
// live health probes the customize hub runs. Served by the hub at /api/telemetry/fleet-projects.

const PATH = "/api/telemetry/fleet-projects";
const REFRESH_MS = 30_000;

type FleetProject = FleetProjectsResponse["projects"][number];

function emitsRealEvents(p: FleetProject): boolean {
  return Object.keys(p.events.byEvent).some((e) => e !== "heartbeat");
}

// Ages are measured from the hub's generatedAt, so render never reads the wall clock.
function ago(iso: string | null, now: number): string {
  if (!iso) return "never";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown";
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

function healthBadge(p: FleetProject): { tone: HubTone; label: string } | null {
  if (!p.health) return null;
  if (p.health.ok) return { tone: "ok", label: `up ${p.health.ms ?? 0}ms` };
  return { tone: "err", label: p.health.status ? `down ${p.health.status}` : "down" };
}

function topEvents(p: FleetProject): string {
  return Object.entries(p.events.byEvent)
    .filter(([e]) => e !== "heartbeat")
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([e, n]) => `${e} ${fmtCompact(n)}`)
    .join(" · ");
}

export function FleetProjectsPanel({ refreshKey }: { refreshKey: number }) {
  const [data, setData] = useState<FleetProjectsResponse | null>(() =>
    hubPeek<FleetProjectsResponse>(PATH),
  );
  const [hubDown, setHubDown] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the local workspace hub, which reads the fleet telemetry store and probes service health.
  useEffect(() => {
    let active = true;
    const load = (force: boolean) => {
      void hubGet<FleetProjectsResponse>(PATH, { force })
        .then((res) => {
          if (!active) return;
          setHubDown(false);
          setData(res);
        })
        .catch(() => {
          if (active) setHubDown(true);
        });
    };
    load(refreshKey > 0);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [refreshKey]);

  const now = data ? Date.parse(data.generatedAt) : 0;
  const projects = data?.projects ?? [];
  const real = projects.filter(emitsRealEvents);
  const lastHour = projects.reduce((a, p) => a + p.events.countLastHour, 0);
  const probed = projects.filter((p) => p.health);
  const up = probed.filter((p) => p.health?.ok);
  const sorted = projects.toSorted(
    (a, b) =>
      b.events.countLastHour - a.events.countLastHour ||
      (b.events.lastAt ?? "").localeCompare(a.events.lastAt ?? "") ||
      a.project.localeCompare(b.project),
  );

  return (
    <>
      {hubDown && !data ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
          Fleet telemetry unreachable on 127.0.0.1:3775 (customize hub).
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <HubKpiCard
          label="Projects reporting"
          value={`${projects.filter((p) => p.events.count > 0).length}/${projects.length}`}
          sub="sent at least one event"
        />
        <HubKpiCard
          label="Real events seen"
          value={`${real.length}`}
          sub={`${projects.length - real.length} heartbeat only so far`}
        />
        <HubKpiCard
          label="Events last hour"
          value={fmtCompact(lastHour)}
          sub="across every project"
        />
        <HubKpiCard
          label="Live health"
          value={`${up.length}/${probed.length}`}
          sub="services answering"
          tone={up.length < probed.length ? "err" : "default"}
        />
      </div>
      <HubPanel
        title={`Every project (${projects.length})`}
        subtitle={
          data
            ? `${fmtCompact(data.storeEvents)} events in the local store · refreshed ${fmtDetroit(data.generatedAt)} · repo summary ${fmtDetroit(data.summaryGeneratedAt)}`
            : "Reading the fleet telemetry store…"
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-2xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-2 py-1.5 font-medium">Project</th>
                <th className="px-2 py-1.5 font-medium">Health</th>
                <th className="px-2 py-1.5 text-right font-medium">Last hour</th>
                <th className="px-2 py-1.5 text-right font-medium">All events</th>
                <th className="px-2 py-1.5 font-medium">Last event</th>
                <th className="px-2 py-1.5 font-medium">What it emits</th>
                <th className="px-2 py-1.5 font-medium">Last commit</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((p) => {
                const health = healthBadge(p);
                const last = p.events.recent[0];
                return (
                  <tr key={p.project} className="border-b border-border/60 align-top">
                    <td className="px-2 py-2">
                      <div className="font-semibold text-foreground">{p.project}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1">
                        <HubBadge tone={emitsRealEvents(p) ? "ok" : "neutral"}>
                          {emitsRealEvents(p) ? "real events" : "heartbeat only"}
                        </HubBadge>
                        {p.kind ? (
                          <span className="text-2xs text-muted-foreground">{p.kind}</span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      {health ? (
                        <HubBadge tone={health.tone}>{health.label}</HubBadge>
                      ) : (
                        <span className="text-muted-foreground">none</span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-right font-semibold tabular-nums text-foreground">
                      {fmtCompact(p.events.countLastHour)}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                      {fmtCompact(p.events.count)}
                    </td>
                    <td className="px-2 py-2">
                      <div className="text-foreground">{ago(p.events.lastAt, now)}</div>
                      {last ? (
                        <div className="max-w-[220px] truncate text-2xs text-muted-foreground">
                          {last.event}
                          {last.note ? ` · ${last.note}` : ""}
                        </div>
                      ) : null}
                    </td>
                    <td className="max-w-[260px] px-2 py-2 text-muted-foreground">
                      {topEvents(p) || "heartbeat only"}
                    </td>
                    <td className="px-2 py-2">
                      <div className="text-foreground">{ago(p.git?.lastCommitAt ?? null, now)}</div>
                      {p.git?.lastCommitSubject ? (
                        <div className="max-w-[240px] truncate text-2xs text-muted-foreground">
                          {p.git.lastCommitSubject}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </HubPanel>
    </>
  );
}
