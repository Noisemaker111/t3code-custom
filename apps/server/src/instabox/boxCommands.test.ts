import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { pipeline } from "./boxCommands.ts";

NodeTest.it("a copy fails at once when its other side is gone", { timeout: 10_000 }, async () => {
  const much = ["head", ["-c", "50000000", "/dev/zero"]] as const;
  await NodeAssert.rejects(
    pipeline(much, "", ["sh", ["-c", "echo connection lost >&2; exit 255"]]),
    /255.*connection lost/,
  );
  const whole = await pipeline(much, "", ["wc", ["-c"]]);
  NodeAssert.equal(whole.toString().trim(), "50000000");
});
