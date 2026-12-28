import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { makeRunningRunTracker } from "./foregroundWork.ts";

NodeTest.test("a thread counts as running from its run's start until that run stops", () => {
  const hasRunningRun = makeRunningRunTracker();
  const run = (threadId, id, status) =>
    hasRunningRun({ type: "run.updated", threadId, payload: { id, status } });
  const usage = (threadId) =>
    hasRunningRun({ type: "provider-thread.updated", threadId, payload: {} });

  NodeAssert.equal(usage("a"), false, "a run not seen starting keeps the check");
  NodeAssert.equal(run("a", "1", "starting"), false);
  NodeAssert.equal(run("a", "1", "running"), true);
  NodeAssert.equal(usage("a"), true);
  NodeAssert.equal(usage("b"), false, "another thread");
  NodeAssert.equal(run("a", "2", "queued"), true, "a message waiting behind it");
  for (const status of ["completed", "failed", "interrupted", "cancelled", "waiting"]) {
    run("a", "1", "running");
    NodeAssert.equal(run("a", "1", status), false, `${status} is checked by its own event`);
    NodeAssert.equal(usage("a"), false);
  }
  run("a", "3", "running");
  NodeAssert.equal(hasRunningRun({ type: "thread.archived", threadId: "a", payload: {} }), false);
});
