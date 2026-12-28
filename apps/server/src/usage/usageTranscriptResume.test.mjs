// A box's save brings a grown chat back as a new file. Only what was added may be read again.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import { readTranscriptRecords } from "./usageTranscriptReader.ts";

const line = (id, output) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId: "session-1",
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: output },
    },
  })}\n`;
const chat = (from, to) =>
  Array.from({ length: to - from }, (_, index) => line(from + index, from + index)).join("");
const outputs = (result) => result.records.map((record) => record.totals.outputTokens);

const replaced = async (t, before, after, change = (position) => position) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "usage-resume-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const path = NodePath.join(dir, "chat.jsonl");
  NodeFS.writeFileSync(path, before);
  const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
  NodeFS.writeFileSync(`${path}.new`, after);
  NodeFS.renameSync(`${path}.new`, path);
  const second = await readTranscriptRecords(path, TEST_FORMATS.claude, change(first.position));
  NodeAssert.notEqual(second.position.fileId, first.position.fileId);
  return second;
};

NodeTest.test("a grown chat that came back as a new file is read from where it grew", async (t) => {
  for (const known of [2, 100]) {
    const second = await replaced(t, chat(0, known), chat(0, known + 2));
    NodeAssert.equal(second.resumed, true);
    NodeAssert.deepEqual(outputs(second), [known, known + 1]);
  }
});

NodeTest.test("another chat in its place is read whole", async (t) => {
  const second = await replaced(t, chat(100, 200), chat(300, 402));
  NodeAssert.equal(second.resumed, false);
  NodeAssert.equal(second.records.length, 102);
});

NodeTest.test(
  "a position saved with a short guard does not carry over to a new file",
  async (t) => {
    const second = await replaced(t, chat(0, 100), chat(0, 102), (position) => ({
      ...position,
      guardLength: 64,
    }));
    NodeAssert.equal(second.resumed, false);
    NodeAssert.equal(second.records.length, 102);
  },
);
