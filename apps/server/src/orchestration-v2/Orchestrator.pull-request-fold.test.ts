import { assert, it } from "@effect/vitest";
import type { ThreadPullRequestLink } from "@t3tools/contracts";

import { foldDuplicatesInto } from "./Orchestrator.ts";

const at = "2026-12-04T12:00:00.000Z";
const link = (
  repository: string,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host: "source.tanstack.com",
  repository,
  number: 49038,
  url: `https://source.tanstack.com/@${repository}/pull/49038`,
  source: "manual",
  linkedAt: at,
  snapshot: null,
  stack: null,
  ...overrides,
});

it("keeps a visible companion duplicate over a dismissed first link", () => {
  const dismissed = link("pingdotgg/t3code.private", { source: "stack-dismissed" });
  const visible = link("pingdotgg/t3code");
  const other = link("pingdotgg/other");

  const folded = foldDuplicatesInto(dismissed, [dismissed, other, visible]);

  assert.strictEqual(folded.existing, visible);
  assert.deepEqual(folded.links, [visible, other]);
});
