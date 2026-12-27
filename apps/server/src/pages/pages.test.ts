// oxlint-disable effecttsgo/global-date -- fixed times.
// Run with `node --test apps/server/src/pages/pages.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { applyPatch } from "../../../web/src/components/workspace-hub/telemetry/patch.ts";
import { planLimits } from "./planLimits.ts";
import { Revisions } from "./revisions.ts";

NodeTest.test("a page patched from the revision it holds equals the whole new value", () => {
  const revisions = new Revisions();
  const first = {
    hours: [1, 2, 3, 4, 5, 6],
    rows: [
      { id: "a", n: 1 },
      { id: "b", n: 2 },
    ],
    old: 1,
  };
  const next = {
    hours: [2, 3, 4, 5, 6, 9],
    rows: [
      { id: "b", n: 3 },
      { id: "a", n: 1 },
    ],
    new: 2,
  };
  const full = JSON.parse(revisions.answer("k", first, null)!);
  NodeAssert.deepEqual(full.full, first);
  NodeAssert.equal(revisions.answer("k", first, full.rev), null);
  const patched = JSON.parse(revisions.answer("k", next, full.rev)!);
  NodeAssert.deepEqual(applyPatch(full.full, patched.patch), next);
  NodeAssert.deepEqual(JSON.parse(revisions.answer("k", next, "unknown")!).full, next);
});

NodeTest.test("a limit's pace comes from how far into its window it was read", () => {
  const at = Date.parse("2026-01-02T00:00:00Z");
  const provider = (usedPercent: number) =>
    planLimits(
      [
        {
          enabled: true,
          instanceId: "codex",
          driver: "codex",
          usageLimits: {
            checkedAt: new Date(at).toISOString(),
            windows: [
              {
                id: "w",
                kind: "weekly",
                label: "Week",
                usedPercent,
                resetsAt: new Date(at + 24 * 3_600_000).toISOString(),
                windowDurationMins: 48 * 60,
              },
            ],
          },
        } as never,
      ],
      [],
    )[0]!;
  NodeAssert.equal(provider(24).projectedPct, 48);
  NodeAssert.equal(provider(24).runsOutAt, null);
  NodeAssert.equal(provider(80).runsOutAt, at + 6 * 3_600_000);
});
