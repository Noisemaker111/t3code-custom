// Projects on the left, the chosen one (or all of them) on the right. On a phone the two are one
// screen each, with a way back; only the pane on screen is built.
import "./telemetry/telemetry.css";

import { ChevronLeftIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ago } from "./telemetry/format";
import type { Fleet } from "./telemetry/model";
import { Setup } from "./telemetry/Setup";
import { buildSubject, type Range } from "./telemetry/subject";
import { useFleet } from "./telemetry/useFleet";
import { WallDetail, WallList, type WallProps } from "./telemetry/Wall";
import { HubSegmented } from "./ui";

const query = () => new URLSearchParams(window.location.search);
const OLD = 10 * 60_000;

/** How old each feed is, and what watching costs: a stale number must not pass for a live one. */
function Freshness({ fleet, checkedAt }: { fleet: Fleet; checkedAt: number }) {
  const age = (at: string | null | undefined) =>
    at ? `${ago(Date.parse(at), fleet.now)} ago` : "never";
  const cpu = fleet.report.proberCpuSecondsPerHour;
  return (
    <div
      data-signal="freshness"
      data-filled="true"
      className="flex shrink-0 flex-wrap gap-x-3 border-t border-border px-3 py-0.5 text-3xs text-muted-foreground"
    >
      {fleet.now - checkedAt > 2 * 60_000 ? (
        <span className="font-semibold">saved {ago(checkedAt, fleet.now)} ago</span>
      ) : null}
      <span>report {fleet.generatedAt ? `${ago(fleet.generatedAt, fleet.now)} ago` : "never"}</span>
      <span>outside checks {age(fleet.report.proberAt)}</span>
      <span>history {age(fleet.series?.generatedAt)}</span>
      <span>Cloudflare {age(fleet.series?.cloudflare?.fetchedAt)}</span>
      {cpu ? <span>checker uses {cpu} CPU-s an hour</span> : null}
    </div>
  );
}

export function TelemetryAnalyticsPage() {
  const [tab, setTab] = useState<"projects" | "setup">("projects");
  const [selected, setSelected] = useState<string | null>(() => query().get("project") || null);
  // On a phone the list is the first screen; a chosen project (or All) replaces it.
  const [opened, setOpened] = useState(() => query().has("project"));
  const [range, setRange] = useState<Range>(() => (Number(query().get("range")) || 168) as Range);
  const [quiet, setQuiet] = useState(false);
  const wide = useMediaQuery("lg");
  const { fleet, alerts, checkedAt, failed, refresh } = useFleet(selected);
  const row = fleet?.rows.find((r) => r.name === selected) ?? null;
  const props: WallProps | null = fleet
    ? {
        fleet,
        subject: buildSubject(fleet, row),
        selected: row?.name ?? null,
        onSelect: (name) => {
          setSelected(name);
          setOpened(true);
        },
        range,
        quiet,
        onQuiet: () => setQuiet((q) => !q),
        alerts,
      }
    : null;

  const nav = (
    <HubSegmented
      value={tab}
      onChange={setTab}
      options={[
        { value: "projects", label: "Projects" },
        { value: "setup", label: "Setup" },
      ]}
    />
  );
  const notices = [
    ...(failed ? ["The telemetry data service on this computer is not answering."] : []),
    ...(fleet?.generatedAt && fleet.now - fleet.generatedAt > OLD
      ? ["These numbers are old: the telemetry loop has not rebuilt the report in over 10 minutes."]
      : []),
    ...(fleet?.series?.notes ?? []),
  ];

  return (
    <SidebarInset className="h-full min-h-0">
      <div
        data-page="telemetry"
        className="flex min-h-0 flex-1 flex-col bg-background text-foreground"
      >
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between gap-2 border-b border-border"
        >
          <div className="flex min-w-0 items-center gap-2">
            {opened && !wide ? (
              <Button
                size="icon-xs"
                variant="ghost"
                className="[-webkit-app-region:no-drag]"
                aria-label="Back to all projects"
                onClick={() => setOpened(false)}
              >
                <ChevronLeftIcon />
              </Button>
            ) : null}
            {/* A phone has no room for it beside the tabs and the range. */}
            <span className="truncate text-sm font-semibold tracking-tight max-sm:sr-only">
              Telemetry
            </span>
            <div className="[-webkit-app-region:no-drag]">{nav}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            <HubSegmented
              value={range}
              onChange={setRange}
              options={[
                { value: 24, label: "24h" },
                { value: 72, label: "3d" },
                { value: 168, label: "7d" },
              ]}
            />
            <Button size="icon-xs" variant="outline" aria-label="Refresh" onClick={refresh}>
              <RefreshCwIcon />
            </Button>
          </div>
        </WorkspacePageHeader>
        {notices.map((note) => (
          <div key={note} className="border-b border-border bg-warning-surface px-3 py-1 text-2xs">
            {note}
          </div>
        ))}
        {tab === "setup" ? (
          <Setup fleet={fleet} />
        ) : props ? (
          <div className="flex min-h-0 flex-1">
            {wide || !opened ? (
              <aside
                className={cn(
                  "min-h-0 w-full shrink-0 overflow-y-auto border-border",
                  wide && "w-[26rem] border-r",
                )}
              >
                <WallList {...props} />
              </aside>
            ) : null}
            {wide || opened ? (
              <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
                <WallDetail key={props.selected ?? ""} {...props} />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="min-h-0 flex-1 p-6 text-sm text-muted-foreground">
            Reading the fleet report…
          </div>
        )}
        {tab === "projects" && fleet ? <Freshness fleet={fleet} checkedAt={checkedAt} /> : null}
      </div>
    </SidebarInset>
  );
}
