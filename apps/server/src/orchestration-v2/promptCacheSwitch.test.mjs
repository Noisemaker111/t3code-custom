import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { needsCompactSwitch } from "./promptCacheSwitch.ts";

const sonnet = { instanceId: "claudeAgent", model: "claude-sonnet-5-6" };
const opus = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
const effort = { ...sonnet, options: [{ id: "effort", value: "high" }] };
const warm = 120_000;

NodeTest.test("a long thread moving to another model or account hands off", () => {
  NodeAssert.ok(needsCompactSwitch({ previous: sonnet, next: opus, contextTokens: warm }));
  NodeAssert.ok(
    needsCompactSwitch({
      previous: sonnet,
      next: { ...sonnet, instanceId: "claude_work" },
      contextTokens: warm,
    }),
  );
});

NodeTest.test("the same model keeps its session, effort changes included", () => {
  NodeAssert.ok(!needsCompactSwitch({ previous: sonnet, next: sonnet, contextTokens: warm }));
  NodeAssert.ok(!needsCompactSwitch({ previous: sonnet, next: effort, contextTokens: warm }));
});

NodeTest.test("a tiny thread just switches", () => {
  NodeAssert.ok(!needsCompactSwitch({ previous: sonnet, next: opus, contextTokens: 30_000 }));
});
