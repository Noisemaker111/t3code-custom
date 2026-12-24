import { EnvironmentId, type PapercutCard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countByStatus,
  inCategory,
  mergePapercuts,
  selectedByEnvironment,
} from "./papercuts.logic";

const card = (id: string, occurrences: number, status: PapercutCard["status"] = "open") =>
  ({ id, occurrences, status, updatedAt: "2026-12-24T00:00:00.000Z" }) as PapercutCard;
const pc = EnvironmentId.make("pc");
const box = EnvironmentId.make("box");

describe("papercut cards", () => {
  const merged = mergePapercuts([
    { environmentId: pc, cards: [card("a", 1), card("b", 5, "fixing")] },
    { environmentId: box, cards: [card("a", 3)] },
  ]);

  it("merges environments with the most frequent first and counts each status", () => {
    expect(merged.map((entry) => entry.key)).toEqual(["pc:b", "box:a", "pc:a"]);
    expect(countByStatus(merged)).toEqual({ open: 2, fixing: 1, fixed: 0, dismissed: 0 });
  });

  it("launches only selected open cards, grouped by their environment", () => {
    const groups = selectedByEnvironment(merged, new Set(["pc:a", "pc:b", "box:a"]));
    expect([...groups].map(([env, cards]) => [env, cards.map((entry) => entry.card.id)])).toEqual([
      [box, ["a"]],
      [pc, ["a"]],
    ]);
  });

  it("filters by category", () => {
    const doc = { ...card("d", 1), category: "stale_doc" as const };
    const all = mergePapercuts([{ environmentId: pc, cards: [card("a", 1), doc] }]);
    expect(inCategory(all, "stale_doc").map((entry) => entry.card.id)).toEqual(["d"]);
    expect(inCategory(all, "all")).toHaveLength(2);
  });
});
