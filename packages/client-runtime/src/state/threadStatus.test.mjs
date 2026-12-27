// What a chat's row says. Run: node --test packages/client-runtime/src/state/threadStatus.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { resolveThreadListRowStatus, resolveThreadListStatus } from "./threadStatus.ts";

const lead = (overrides) => ({
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  runtime: { status: "idle" },
  blockedOnThreadWait: false,
  connectionPhase: "connected",
  remoteWorking: false,
  runningSubagentCount: 0,
  latestRun: null,
  ...overrides,
});

const failedRun = { status: "failed", completedAt: "2026-01-02T00:00:00.000Z" };
const failedHelper = (overrides) =>
  lead({
    runtime: { status: "failed" },
    latestRun: failedRun,
    lineage: { relationshipToParent: "subagent" },
    settledOverride: null,
    ...overrides,
  });

NodeTest.test("a lead whose helpers are still running reads as working", () => {
  NodeAssert.equal(resolveThreadListStatus(lead({ runningSubagentCount: 7 })), "working");
  NodeAssert.equal(
    resolveThreadListStatus(
      lead({
        runtime: { status: "running" },
        blockedOnThreadWait: true,
        runningSubagentCount: 2,
      }),
    ),
    "working",
  );
});

NodeTest.test("parked on something other than helpers still reads as waiting", () => {
  NodeAssert.equal(resolveThreadListStatus(lead({})), "waiting");
});

NodeTest.test("a helper's failure stops counting once its lead has the result", () => {
  NodeAssert.equal(resolveThreadListRowStatus(failedHelper({})), "failed");
  NodeAssert.equal(
    resolveThreadListRowStatus(failedHelper({ settledOverride: "settled" })),
    "ready",
  );
});

NodeTest.test("a settled chat that is no helper keeps its failure", () => {
  NodeAssert.equal(
    resolveThreadListRowStatus(
      failedHelper({ lineage: { relationshipToParent: null }, settledOverride: "settled" }),
    ),
    "failed",
  );
});
