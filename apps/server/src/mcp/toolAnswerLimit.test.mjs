// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

import { answerInTime } from "./toolAnswerLimit.ts";

const answer = (call) => Effect.runPromise(answerInTime("t3_example", call, "50 millis"));

NodeTest.test("a tool that never answers gives its agent an error", { timeout: 5000 }, async () => {
  for (const stuck of [Effect.never, Effect.uninterruptible(Effect.never)]) {
    const result = await answer(stuck);
    NodeAssert.equal(result.isError, true);
    NodeAssert.match(result.content[0].text, /t3_example gave no answer within a minute/);
  }
});

NodeTest.test("a tool that answers, or fails, is passed on as it is", async () => {
  NodeAssert.equal(await answer(Effect.succeed("done")), "done");
  await NodeAssert.rejects(answer(Effect.fail(new Error("no such thread"))), /no such thread/);
});
