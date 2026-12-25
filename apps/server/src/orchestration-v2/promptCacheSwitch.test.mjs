import assert from "node:assert/strict";
import { test } from "node:test";

import { needsCompactSwitch } from "./promptCacheSwitch.ts";

const sonnet = { instanceId: "claudeAgent", model: "claude-sonnet-5-6" };
const opus = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
const effort = { ...sonnet, options: [{ id: "effort", value: "high" }] };
const warm = 120_000;

test("a long thread moving to another model or account hands off", () => {
  assert.ok(needsCompactSwitch({ previous: sonnet, next: opus, contextTokens: warm }));
  assert.ok(
    needsCompactSwitch({
      previous: sonnet,
      next: { ...sonnet, instanceId: "claude_work" },
      contextTokens: warm,
    }),
  );
});

test("the same model keeps its session, effort changes included", () => {
  assert.ok(!needsCompactSwitch({ previous: sonnet, next: sonnet, contextTokens: warm }));
  assert.ok(!needsCompactSwitch({ previous: sonnet, next: effort, contextTokens: warm }));
});

test("a tiny thread just switches", () => {
  assert.ok(!needsCompactSwitch({ previous: sonnet, next: opus, contextTokens: 30_000 }));
});
