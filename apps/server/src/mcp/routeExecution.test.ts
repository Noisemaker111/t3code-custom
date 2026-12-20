import { expect, it } from "@effect/vitest";
import { observedRouteModel } from "./routeExecution.ts";

const usage = { usageScope: "main_agent", usageStatus: "complete", models: ["actual"] };

it("uses a single reported model from complete main-agent usage", () => {
  expect(observedRouteModel({ turnTokenUsage: usage })).toBe("actual");
  expect(observedRouteModel({ model: "actual", turnTokenUsage: usage })).toBe("actual");
  expect(observedRouteModel({ model: "actual" })).toBe("actual");
});

it("leaves ambiguous, missing and local-only execution unassigned", () => {
  expect(observedRouteModel(undefined)).toBeUndefined();
  expect(observedRouteModel({ model: "other", turnTokenUsage: usage })).toBeUndefined();
  for (const change of [
    { models: ["a", "b"] },
    { usageStatus: "partial" },
    { usageScope: "other" },
    { localCommand: true },
  ]) {
    expect(observedRouteModel({ turnTokenUsage: { ...usage, ...change } })).toBeUndefined();
  }
});
