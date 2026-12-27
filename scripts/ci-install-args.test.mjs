import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { installArgs } from "./ci-install-args.mjs";

const none = () => [];

NodeTest.test("a web change skips every optional app", () => {
  NodeAssert.equal(installArgs(["apps/web/src/a.tsx"], none).length, 5);
});
NodeTest.test("a change in an app, or one that app imports, installs it", () => {
  NodeAssert.ok(!installArgs(["apps/mobile/src/a.ts"], none).includes("--filter=!@t3tools/mobile"));
  const args = installArgs(["packages/shared/src/model.ts"], (names) => {
    NodeAssert.deepEqual(names, ["model"]);
    return ["apps/mobile/src/b.ts"];
  });
  NodeAssert.ok(!args.includes("--filter=!@t3tools/mobile"));
  NodeAssert.ok(args.includes("--filter=!@t3tools/docs"));
});
NodeTest.test("a dependency change installs everything", () => {
  NodeAssert.deepEqual(installArgs(["pnpm-lock.yaml"], none), []);
});
