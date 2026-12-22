// Projects on the left, the chosen one (or all of them) on the right. On a phone the two are one
// screen each, with a way back; only the pane on screen is built.
import { useState } from "react";

import { ago } from "./telemetry/format";
import type { Fleet } from "./telemetry/model";
import { Setup } from "./telemetry/Setup";
import { buildSubject, type Range } from "./telemetry/subject";
import { useFleet } from "./telemetry/useFleet";
import { WallDetail, WallList, type WallProps } from "./telemetry/Wall";
import { HubSegmented } from "./ui";
import { WallPage } from "./wall/WallPage";

const query = () => new URLSearchParams(window.location.search);
const OLD = 10 * 60_000;

/** How old each feed is, and what watching costs: a stale number must not pass for a live one. */
function Freshness({ fleet, checkedAt }: { fleet: Fleet; checkedAt: number }) {
  const age = (at: string | null | undefined) =>
    at ? `${ago(Date.parse(at), fleet.now)} ago` : "never";
  const cpu = fleet.report.proberCpuSecondsPerHour;
  return (
    <>
      {fleet.now - checkedAt > 2 * 60_000 ? (
        <span className="font-semibold">saved {ago(checkedAt, fleet.now)} ago</span>
      ) : null}
      <span>report {fleet.generatedAt ? `${ago(fleet.generatedAt, fleet.now)} ago` : "never"}</span>
      <span>outside checks {age(fleet.report.proberAt)}</span>
      <span>history {age(fleet.series?.generatedAt)}</span>
      <span>Cloudflare {age(fleet.series?.cloudflare?.fetchedAt)}</span>
      {cpu ? <span>checker uses {cpu} CPU-s an hour</span> : null}
    </>
  );
}

export function TelemetryAnalyticsPage() {
  const [tab, setTab] = useState<"projects" | "setup">("projects");
  const [selected, setSelected] = useState<string | null>(() => query().get("project") || null);
  // On a phone the list is the first screen; a chosen project (or All) replaces it.
  const [opened, setOpened] = useState(() => query().has("project"));
  const [range, setRange] = useState<Range>(() => (Number(query().get("range")) || 168) as Range);
  const [quiet, setQuiet] = useState(false);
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
    <WallPage
      page="telemetry"
      title="Telemetry"
      nav={nav}
      controls={
        <HubSegmented
          value={range}
          onChange={setRange}
          options={[
            { value: 24, label: "24h" },
            { value: 72, label: "3d" },
            { value: 168, label: "7d" },
          ]}
        />
      }
      onRefresh={refresh}
      notices={notices}
      list={tab === "projects" && props ? <WallList {...props} /> : undefined}
      opened={opened}
      onBack={() => setOpened(false)}
      footer={
        tab === "projects" && fleet ? <Freshness fleet={fleet} checkedAt={checkedAt} /> : undefined
      }
    >
      {tab === "setup" ? (
        <Setup fleet={fleet} />
      ) : props ? (
        <WallDetail key={props.selected ?? ""} {...props} />
      ) : (
        <p className="p-6 text-sm text-muted-foreground">Reading the fleet report…</p>
      )}
    </WallPage>
  );
}
