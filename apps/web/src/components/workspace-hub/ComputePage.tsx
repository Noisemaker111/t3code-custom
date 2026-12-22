// Machines on the left; all of them, or one, on the right. Asked for every five seconds while it is
// on screen, not at all while hidden or paused.
import { PauseIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { ComputeWall, MachineDetail } from "./compute/ComputeWall";
import { MachineList } from "./compute/Machines";
import { flags } from "./compute/model";
import type { ComputeSection } from "./compute/types";
import { refresh } from "./telemetry/feed";
import { ago } from "./telemetry/format";
import { usePage } from "./wall/usePage";
import { WallPage } from "./wall/WallPage";

const LIVE_MS = 5_000;

export function ComputePage() {
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const { data, notices, checkedAt, now } = usePage<ComputeSection>(
    "/api/page/compute",
    paused ? Infinity : LIVE_MS,
  );
  const place = data?.places.find((p) => p.id === selected) ?? null;
  const select = (id: string | null) => {
    setSelected(id);
    setOpened(true);
  };
  return (
    <WallPage
      page="compute"
      title="Compute"
      controls={
        <Button size="xs" variant="outline" onClick={() => setPaused((p) => !p)}>
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused ? "Resume" : "Pause"}
        </Button>
      }
      onRefresh={refresh}
      notices={notices}
      list={data ? <MachineList data={data} selected={selected} onSelect={select} /> : undefined}
      opened={opened}
      onBack={() => setOpened(false)}
      footer={
        data ? (
          <>
            <span className={paused ? "font-semibold" : undefined}>
              {paused ? "paused, " : ""}checked {ago(checkedAt, now)} ago
            </span>
            <span>asks every {LIVE_MS / 1000}s while open</span>
          </>
        ) : undefined
      }
    >
      {!data ? (
        <p className="p-6 text-sm text-muted-foreground">Reading the machines…</p>
      ) : place ? (
        <MachineDetail
          key={place.id}
          data={data}
          place={place}
          now={now}
          onChanged={refresh}
          onSelect={select}
        />
      ) : (
        <ComputeWall
          data={data}
          now={now}
          onChanged={refresh}
          onSelect={select}
          flags={flags(data, select)}
        />
      )}
    </WallPage>
  );
}
