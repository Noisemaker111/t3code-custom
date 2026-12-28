import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  decideWatchSend,
  isExternallyWatched,
  isPausedOnPullRequest,
  launchNoticeText,
  parseExternalWatchers,
  replaceWatchesForPair,
  shouldNotifyLaunchWatch,
  unwatchPair,
} from "./launchWatchPolicy.ts";

NodeTest.test("parseExternalWatchers handles owners.json shape and invalid JSON safely", () => {
  const parsed = parseExternalWatchers(
    JSON.stringify({
      owners: ["hq-1"],
      watch: { "hq-1": ["worker-a", "worker-b"] },
      history: [{ worker: "worker-a", to: "hq-1" }],
    }),
  );
  NodeAssert.equal(parsed.owners.has("hq-1"), true);
  NodeAssert.equal(parsed.watch.get("hq-1")?.has("worker-a"), true);
  NodeAssert.equal(parsed.watch.get("hq-1")?.has("worker-b"), true);

  const broken = parseExternalWatchers("{not json");
  NodeAssert.equal(broken.owners.size, 0);
  NodeAssert.equal(broken.watch.size, 0);
});

NodeTest.test(
  "isExternallyWatched covers HQ-owned and newly launched workers unless HQ_ALERT_OFF",
  () => {
    const fromOwnersJson = parseExternalWatchers(
      JSON.stringify({ watch: { "hq-main": ["worker-1", "worker-2"] } }),
    );
    // Existing watched worker
    NodeAssert.equal(isExternallyWatched(fromOwnersJson, "hq-main", "worker-1"), true);
    // Brand-new worker launched by HQ before `hq owners --assign` runs
    NodeAssert.equal(isExternallyWatched(fromOwnersJson, "hq-main", "worker-brand-new"), true);
    // Non-HQ caller is NOT suppressed
    NodeAssert.equal(isExternallyWatched(fromOwnersJson, "other-thread", "worker-1"), false);
    // HQ_ALERT_OFF disables external suppression so native watches still function
    NodeAssert.equal(
      isExternallyWatched(fromOwnersJson, "hq-main", "worker-1", { alertOff: true }),
      false,
    );

    // Explicit `owners` array covers HQ even when `watch` is temporarily empty
    const emptyWatch = parseExternalWatchers(JSON.stringify({ owners: ["hq-main"], watch: {} }));
    NodeAssert.equal(isExternallyWatched(emptyWatch, "hq-main", "worker-new"), true);
  },
);

NodeTest.test("decideWatchSend suppresses external owners and notifyOnCompletion=false", () => {
  const base = {
    callerId: "hq-main",
    threadId: "worker-1",
    taskId: undefined,
    delivery: "started",
    notifyOnCompletion: undefined,
    targetCreatedBy: "agent",
    hasReverseWatch: false,
    externallyWatched: false,
  };

  // A send watches only when the sender asks to be woken
  NodeAssert.equal(decideWatchSend(base), "skip");
  const asked = { ...base, notifyOnCompletion: true };
  NodeAssert.equal(decideWatchSend(asked), "watch");

  // Explicit opt-out unwatches any existing watch
  NodeAssert.equal(decideWatchSend({ ...base, notifyOnCompletion: false }), "unwatch");

  // External alert owner (HQ) always unwatches even if notifyOnCompletion omitted or true
  NodeAssert.equal(decideWatchSend({ ...base, externallyWatched: true }), "unwatch");
  NodeAssert.equal(
    decideWatchSend({ ...base, notifyOnCompletion: true, externallyWatched: true }),
    "unwatch",
  );

  // Steer does not register a new watch; user-created threads are never watched
  NodeAssert.equal(decideWatchSend({ ...asked, delivery: "steered" }), "skip");
  NodeAssert.equal(decideWatchSend({ ...asked, targetCreatedBy: "user" }), "skip");
  NodeAssert.equal(decideWatchSend({ ...asked, taskId: "node:1" }), "skip");
  NodeAssert.equal(decideWatchSend({ ...asked, hasReverseWatch: true }), "skip");
});

NodeTest.test(
  "replaceWatchesForPair and unwatchPair prevent stacked watches per (callerId, threadId)",
  () => {
    const open = new Map();
    open.set("here:w1:run:13", { callerId: "c1", threadId: "w1", runId: "run:13" });
    open.set("here:w1:run:14", { callerId: "c1", threadId: "w1", runId: "run:14" });
    open.set("here:w2:run:1", { callerId: "c1", threadId: "w2", runId: "run:1" });

    const next = { callerId: "c1", threadId: "w1", runId: "run:15" };
    const replaced = replaceWatchesForPair(open, "here:w1:run:15", next);
    NodeAssert.equal(replaced, 2);
    NodeAssert.equal(open.size, 2);
    NodeAssert.equal(open.has("here:w1:run:15"), true);
    NodeAssert.equal(open.has("here:w2:run:1"), true);

    const removed = unwatchPair(open, "c1", "w1");
    NodeAssert.equal(removed, 1);
    NodeAssert.equal(open.size, 1);
    NodeAssert.equal(open.has("here:w2:run:1"), true);
  },
);

NodeTest.test(
  "a launch notice carries the final message, and stale or superseded ones are dropped",
  () => {
    const base = {
      status: "completed",
      callerDeletedOrArchived: false,
      stillOpen: true,
      externallyWatched: false,
      latestRunId: "run:10",
      watchRunId: "run:10",
      targetSettledOrGone: false,
    };

    NodeAssert.equal(shouldNotifyLaunchWatch(base), true);
    // Superseded by newer run (e.g. worker auto-continued to run:11)
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, latestRunId: "run:11" }), false);
    // Watch was removed/replaced while waiting
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, stillOpen: false }), false);
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, externallyWatched: true }), false);
    // Target settled or gone
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, targetSettledOrGone: true }), false);
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, status: "gone" }), false);
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, callerDeletedOrArchived: true }), false);
    // A worker that just wrote to its launcher is not announced a second time; a failure still is.
    NodeAssert.equal(shouldNotifyLaunchWatch({ ...base, alreadyReported: true }), false);
    NodeAssert.equal(
      shouldNotifyLaunchWatch({ ...base, status: "failed", alreadyReported: true }),
      true,
    );
    const notice = (status, reply) =>
      launchNoticeText({ target: "[A](t)", status, reply, read: "threadId t" });
    const lead = "The thread you launched, [A](t),";
    NodeAssert.equal(notice("completed", "Done."), `${lead} finished. Its final message:\n\nDone.`);
    NodeAssert.match(notice("completed", "Ship **it?**"), /asked a question\./);
    NodeAssert.match(notice("interrupted", "x"), /was stopped\./);
    NodeAssert.match(notice("failed"), /failed without a final message\. Read it with/);
    NodeAssert.match(notice("completed", "One two. ".repeat(400)), /two\.\n\n\[Cut here\. Read/);
  },
);

NodeTest.test("a turn that ends with its pull request still merging is a pause", () => {
  const base = { status: "completed", reply: "PR is in the queue.", watchesPullRequest: true };
  NodeAssert.equal(isPausedOnPullRequest(base), true);
  NodeAssert.equal(isPausedOnPullRequest({ ...base, watchesPullRequest: false }), false);
  NodeAssert.equal(isPausedOnPullRequest({ ...base, status: "failed" }), false);
  NodeAssert.equal(isPausedOnPullRequest({ ...base, reply: "Merge it anyway?" }), false);
});
