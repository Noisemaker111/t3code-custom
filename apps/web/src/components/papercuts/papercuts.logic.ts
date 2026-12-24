import type {
  EnvironmentId,
  PapercutCard,
  PapercutCategory,
  PapercutStatus,
} from "@t3tools/contracts";

export interface EnvironmentPapercut {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly card: PapercutCard;
}

/** Cards of every environment, the most often and most recently hit first. */
export function mergePapercuts(
  snapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly cards: ReadonlyArray<PapercutCard>;
  }>,
): ReadonlyArray<EnvironmentPapercut> {
  return snapshots
    .flatMap(({ environmentId, cards }) =>
      cards.map((card) => ({ key: `${environmentId}:${card.id}`, environmentId, card })),
    )
    .toSorted(
      (a, b) =>
        b.card.occurrences - a.card.occurrences || b.card.updatedAt.localeCompare(a.card.updatedAt),
    );
}

export const CATEGORY_LABELS: Record<PapercutCategory, string> = {
  papercut: "Papercut",
  stale_doc: "Stale Doc",
  issue: "Issue",
};

/** `all` keeps every category. */
export const inCategory = (
  papercuts: ReadonlyArray<EnvironmentPapercut>,
  category: PapercutCategory | "all",
) =>
  category === "all"
    ? papercuts
    : papercuts.filter((papercut) => papercut.card.category === category);

export function countByStatus(
  papercuts: ReadonlyArray<EnvironmentPapercut>,
): Record<PapercutStatus, number> {
  const counts = { open: 0, fixing: 0, fixed: 0, dismissed: 0 };
  for (const { card } of papercuts) counts[card.status] += 1;
  return counts;
}

/** The selected cards a launch would take: only open ones, so a hidden or taken card never goes. */
export function selectedByEnvironment(
  papercuts: ReadonlyArray<EnvironmentPapercut>,
  selected: ReadonlySet<string>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<EnvironmentPapercut>> {
  const groups = new Map<EnvironmentId, Array<EnvironmentPapercut>>();
  for (const papercut of papercuts) {
    if (papercut.card.status !== "open" || !selected.has(papercut.key)) continue;
    const group = groups.get(papercut.environmentId);
    if (group) group.push(papercut);
    else groups.set(papercut.environmentId, [papercut]);
  }
  return groups;
}
