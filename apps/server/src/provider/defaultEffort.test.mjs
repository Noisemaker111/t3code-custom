import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";

import {
  chooseAntigravityThinkingDefault,
  resolveAntigravityDefaultThoughtLevel,
} from "./acp/AntigravityAcpSupport.ts";
import { buildAntigravityModelsFromSession } from "./AntigravityProvider.ts";
import { codexDefaultReasoningEffortOverride } from "./CodexProvider.ts";
import { hydrateCachedProvider } from "./providerStatusCache.ts";

const mkOpt = (cur, vals) => ({
  id: "thought_level",
  name: "Thinking",
  category: "thought_level",
  type: "select",
  currentValue: cur,
  options: vals.map((value) => ({ value, name: value })),
});

NodeTest.test("Antigravity defaults thought_level to medium unless chosen", () => {
  const lvls = ["low", "medium", "high", "xhigh"];
  const tiered = ["low", "medium", "tiered-high"];
  NodeAssert.equal(resolveAntigravityDefaultThoughtLevel(lvls, "high"), "medium");
  NodeAssert.equal(resolveAntigravityDefaultThoughtLevel(tiered, "tiered-high"), "medium");
  NodeAssert.equal(resolveAntigravityDefaultThoughtLevel(lvls, "low"), "low");

  const pick = (cur, vals, sel, legacy = false) =>
    chooseAntigravityThinkingDefault({
      configOptions: [mkOpt(cur, vals)],
      modelSelection: sel,
      legacyModelApplied: legacy,
    });
  NodeAssert.deepEqual(pick("high", lvls, {}), { id: "thought_level", value: "medium" });
  NodeAssert.deepEqual(pick("tiered-high", tiered, { options: [] }), {
    id: "thought_level",
    value: "medium",
  });
  NodeAssert.equal(
    pick("high", lvls, { options: [{ id: "thought_level", value: "xhigh" }] }),
    undefined,
  );
  NodeAssert.equal(pick("high", lvls, {}, true), undefined);
});

NodeTest.test("catalog, cache hydration, Codex, and manifest cap at medium", () => {
  const mOpt = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Neon" }],
  };
  const models = buildAntigravityModelsFromSession({
    configOptions: [mOpt, mkOpt("high", ["low", "medium", "high"])],
  });
  const desc = models[0].capabilities.optionDescriptors[0];
  NodeAssert.equal(desc.currentValue, "medium");

  const base = { instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true };
  const stale = [
    { ...models[0], capabilities: { optionDescriptors: [{ ...desc, currentValue: "high" }] } },
  ];
  const hydrated = hydrateCachedProvider({
    fallbackProvider: { ...base, models: [] },
    cachedProvider: { ...base, models: stale },
  });
  NodeAssert.equal(hydrated.models[0].capabilities.optionDescriptors[0].currentValue, "medium");

  const lvls = ["low", "medium", "high"];
  NodeAssert.equal(codexDefaultReasoningEffortOverride("gpt-6.3-astra", "high", lvls), "medium");
  NodeAssert.equal(codexDefaultReasoningEffortOverride("gpt-6.3-astra", "low", lvls), undefined);

  const manifest = JSON.parse(
    NodeFS.readFileSync(new URL("./model-manifest.json", import.meta.url), "utf8"),
  );
  NodeAssert.equal(manifest.providers.antigravity.defaults.chat, "gemini-3.8-flash-medium");
  for (const prof of Object.values(manifest.providers.claudeAgent.profiles)) {
    for (const d of prof.capabilities?.optionDescriptors ?? []) {
      if (d.id === "effort" && d.type === "select") {
        NodeAssert.deepEqual(
          d.options.filter((o) => o.isDefault).map((o) => o.id),
          ["medium"],
        );
      }
    }
  }
});
