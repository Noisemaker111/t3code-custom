import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { compactThreadList, compactThreadRead } from "./compactResults.ts";

const encodeRead = Schema.encodeUnknownSync(OrchestratorMcpThreadReadResult);
const encodeList = Schema.encodeUnknownSync(OrchestratorMcpThreadListResult);

const at = "2026-12-28T04:00:00.000Z";
const helper = "thread:subagent:helper";

// A helper its provider runs has no T3 runs: every run id in the answer is null.
const thread = {
  threadId: helper,
  projectId: "project-1",
  title: "Helper",
  status: "completed",
  latestRunId: null,
  activeRunId: null,
  providerInstanceId: "claudeAgent",
  model: "claude-sonnet-5-5",
  branch: null,
  readOnly: true,
  runCount: 0,
  itemCount: 1,
  pendingRequestCount: 0,
  archived: false,
  updatedAt: at,
};
const read = {
  thread,
  recentRuns: [],
  items: [
    {
      position: 0,
      visibility: "local",
      sourceThreadId: helper,
      itemId: "item-1",
      runId: null,
      messageId: null,
      type: "assistant_message",
      status: "completed",
      title: null,
      text: "Done.",
      textTruncated: false,
      updatedAt: at,
    },
  ],
  nextPosition: 0,
  hasMore: false,
};

NodeTest.test("a helper thread without runs can be read in the short form", () => {
  const encoded = encodeRead(compactThreadRead({ threadId: helper }, read));
  NodeAssert.equal(encoded.thread.latestRunId, null);
  NodeAssert.equal(encoded.items[0].runId, null);
  NodeAssert.equal(encoded.items[0].text, "Done.");
  // What the contract lets go is still left out.
  for (const key of ["activeRunId", "branch", "archived"])
    NodeAssert.ok(!(key in encoded.thread), key);
  NodeAssert.ok(!("title" in encoded.items[0]));
});

NodeTest.test("a helper thread without runs can be listed in the short form", () => {
  const page = {
    projectId: null,
    currentThreadId: null,
    threads: [thread],
    nextCursor: null,
    total: 1,
  };
  const encoded = encodeList(compactThreadList(page));
  NodeAssert.equal(encoded.threads[0].threadId, helper);
});
