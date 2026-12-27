// The page's one view of the data: the fleet section, with the open project's detail laid over it.
import type { FleetSection, ProjectSection } from "@t3tools/shared/telemetrySections";

import { refresh, telemetryPath, useSection, withDetail } from "./feed";
import { buildFleet, type Fleet } from "./model";

export function useFleet(selected: string | null) {
  const all = useSection(telemetryPath(""));
  const detail = useSection(selected === null ? null : telemetryPath(selected));
  const section = all.value as FleetSection | null;
  const open = detail.value as ProjectSection | null;
  const merged = section && withDetail(section, open);
  // Ages are measured from the newest answer or recall, not from each render.
  const now = Math.max(all.now, detail.now);
  const fleet: Fleet | null = merged ? buildFleet(merged.report, merged.series, now) : null;
  return {
    fleet,
    alerts: merged?.alerts ?? [],
    checkedAt: all.checkedAt,
    failed: all.failed,
    refresh,
  };
}
