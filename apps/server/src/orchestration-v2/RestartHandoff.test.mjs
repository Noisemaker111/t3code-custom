import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { contextDeliveryUncertain } from "./ContextHandoffDelivery.ts";
import {
  isRestartContinuationSource,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";

const providerThread = { id: "thread", nativeThreadRef: { nativeId: "session" } };

/** The records a run leaves at each point its start can be cut. */
const start = (run, reached) => ({
  handoffs: [
    {
      toProviderThreadId: "thread",
      delivery: {
        runId: run,
        nativeThreadId: "session",
        status: reached === "accepted" ? "inline" : "pending",
      },
    },
  ],
  attempts: [{ id: `${run}:1`, runId: run }],
  providerTurns: reached === "nothing" ? [] : [{ runAttemptId: `${run}:1` }],
});

const uncertain = (records, injectsHistory = false) =>
  contextDeliveryUncertain({ ...records, providerThread, injectsHistory });

NodeTest.test("a start that sent nothing keeps the session, so its subagents can resume", () => {
  // No box, or a restart while waiting for one.
  NodeAssert.equal(uncertain(start("run", "nothing")), false);
});

NodeTest.test("a start cut after its prompt may have been read replaces the session", () => {
  NodeAssert.equal(uncertain(start("run", "prompting")), true);
  NodeAssert.equal(uncertain(start("run", "accepted")), false);
});

NodeTest.test("a prompt Claude dropped unread keeps the session", () => {
  const records = start("run", "prompting");
  records.providerTurns[0].promptDropped = true;
  NodeAssert.equal(uncertain(records), false);
});

NodeTest.test("injected history has no turn to prove it was not sent", () => {
  NodeAssert.equal(uncertain(start("run", "nothing"), true), true);
});

const helpers = Array.from({ length: 14 }, (_, index) => ({
  kind: "subagent",
  label: `helper ${index} (id a${index}; resume it with SendMessage to 'a${index}')`,
  id: `${index}`,
}));
const shells = Array.from({ length: 12 }, (_, index) => ({
  kind: "shell",
  label: `shell ${index}`,
  id: `s${index}`,
}));

NodeTest.test("the continuation names every cut subagent by id", () => {
  const note = restartCancelledBackgroundWorkNote([...shells, ...helpers]);
  for (const [index] of helpers.entries()) NodeAssert.ok(note.includes(`to 'a${index}')`));
  NodeAssert.ok(note.endsWith("- and 2 more"));
});

NodeTest.test("a failed turn continues only for the subagents it lost", () => {
  const failed = (work) => ({
    status: "failed",
    activeAttemptId: "run:1",
    restartCancelledBackgroundWork: work,
  });
  NodeAssert.equal(isRestartContinuationSource(failed(helpers), []), true);
  NodeAssert.equal(isRestartContinuationSource(failed(shells), []), false);
  NodeAssert.equal(isRestartContinuationSource(failed([]), []), false);
});

/** A lead at restart: its latest run in `status`, with one open item of `type`. */
const lead = (status, type, startedIn = "run") => ({
  thread: {
    providerInstanceId: "claude",
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    id: "lead",
  },
  runs: [
    {
      id: "run",
      ordinal: 1,
      status,
      startedAt: 1,
      providerInstanceId: "claude",
      providerThreadId: "thread",
      activeAttemptId: "run:1",
    },
  ],
  providerThreads: [
    {
      id: "thread",
      appThreadId: "lead",
      ownerNodeId: null,
      providerInstanceId: "claude",
      providerSessionId: "live",
      driver: "claudeAgent",
      status: "idle",
      nativeThreadRef: { nativeId: "session", strength: "strong", driver: "claudeAgent" },
    },
  ],
  providerSessions: [
    { id: "live", providerInstanceId: "claude", driver: "claudeAgent", status: "ready" },
  ],
  providerTurns: [],
  runtimeRequests: [],
  turnItems: [
    {
      type,
      input: "sleep 20",
      origin: "provider_native",
      status: "running",
      runId: startedIn,
      providerThreadId: "thread",
    },
  ],
});

NodeTest.test(
  "a lead is woken for a lost command its last turn started, not for an older one",
  () => {
    const command = "command_execution";
    NodeAssert.equal(restartContinuationRun(lead("completed", command), 0)?.id, "run");
    NodeAssert.equal(restartContinuationRun(lead("completed", command, "older"), 0), undefined);
  },
);

NodeTest.test("a lead whose turn failed is woken for the subagents still running", () => {
  NodeAssert.equal(restartContinuationRun(lead("failed", "subagent"), 0)?.id, "run");
  NodeAssert.equal(restartContinuationRun(lead("failed", "dynamic_tool"), 0), undefined);
  NodeAssert.equal(restartContinuationRun(lead("interrupted", "subagent"), 0), undefined);
});
