import assert from "node:assert/strict";
import { test } from "node:test";

import { installArgs } from "./ci-install-args.mjs";

const none = () => [];

test("a web change skips every optional app", () => {
  assert.equal(installArgs(["apps/web/src/a.tsx"], none).length, 5);
});
test("a change in an app, or one that app imports, installs it", () => {
  assert.ok(!installArgs(["apps/mobile/src/a.ts"], none).includes("--filter=!@t3tools/mobile"));
  const args = installArgs(["packages/shared/src/model.ts"], (names) => {
    assert.deepEqual(names, ["model"]);
    return ["apps/mobile/src/b.ts"];
  });
  assert.ok(!args.includes("--filter=!@t3tools/mobile"));
  assert.ok(args.includes("--filter=!@t3tools/docs"));
});
test("a dependency change installs everything", () => {
  assert.deepEqual(installArgs(["pnpm-lock.yaml"], none), []);
});
