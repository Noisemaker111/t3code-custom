import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { changesToAct } from "./pullRequestWatch.ts";

const passed = { kind: "checks-passed", count: 2, required: false };
const failed = { kind: "checks-failed", failed: [] };
const conflict = { kind: "conflicting" };

NodeTest.test("passing checks wake a chat only when it has to merge the pull request", () => {
  NodeAssert.deepEqual(changesToAct([passed], true), []);
  NodeAssert.deepEqual(changesToAct([passed], false), [passed]);
  NodeAssert.deepEqual(changesToAct([failed, passed, conflict], true), [failed, conflict]);
});
