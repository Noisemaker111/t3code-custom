import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { installArgs, testsToRun } from "./ci-plan.mjs";

const packages = readWorkspace();
const skipped = (changed, importers = []) =>
  installArgs(changed, packages, () => importers).map((arg) => arg.replace("--filter=!", ""));

NodeTest.test("a web change skips every app it cannot reach", () => {
  NodeAssert.equal(skipped(["apps/web/src/a.tsx"]).length, 5);
});
NodeTest.test("an app is installed when it changed or imports what changed", () => {
  NodeAssert.ok(!skipped(["apps/mobile/src/a.ts"]).includes("@t3tools/mobile"));
  const shared = skipped(["packages/shared/src/model.ts"], ["apps/mobile/src/b.ts"]);
  NodeAssert.ok(!shared.includes("@t3tools/mobile"));
  NodeAssert.ok(shared.includes("t3code-relay"));
  // The site is built from packages/shared, so its Astro check runs.
  NodeAssert.ok(!shared.includes("@t3tools/marketing"));
});
NodeTest.test("a change that runs everything installs everything", () => {
  NodeAssert.deepEqual(skipped(["pnpm-lock.yaml"]), []);
  NodeAssert.deepEqual(skipped([".github/workflows/checks.yml"]), []);
});
NodeTest.test("tests run for the packages a change reaches", () => {
  const tests = [
    "apps/server/src/a.test.ts",
    "apps/web/src/b.test.ts",
    ".github/scripts/c.test.cjs",
  ];
  NodeAssert.deepEqual(testsToRun(["apps/web/src/a.tsx"], packages, tests), tests.slice(1));
  NodeAssert.deepEqual(testsToRun(["packages/shared/src/a.ts"], packages, tests), tests);
});
