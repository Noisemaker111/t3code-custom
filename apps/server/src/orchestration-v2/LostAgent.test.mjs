// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import { InstaBoxThreadManager } from "../instabox/InstaBoxThreadManager.ts";

const LOST = "The connection to this thread's box was lost.";
const exited = {
  class: "transport_error",
  message: "Claude Code process exited with code 255.",
  code: "process_exited_nonzero",
  retryable: null,
};

/** Runs a test with a box whose agent is lost whenever `box.lost` says so. */
const runWithAgent = Effect.fn("LostAgent.runWithAgent")(
  function* (test) {
    const agent = yield* FakeAgent.make;
    const box = { lost: undefined };
    const manager = yield* InstaBoxThreadManager;
    const boxes = Layer.succeed(InstaBoxThreadManager, {
      ...manager,
      lostAgent: () => Effect.succeed(box.lost),
    });
    yield* test({ agent, box }).pipe(
      Effect.provide(FakeAgent.layer(agent.registry).pipe(Layer.provide(boxes))),
    );
  },
  Effect.timeout("30 seconds"),
  Effect.scoped,
);
const withAgent = (test) => Effect.runPromise(runWithAgent(test));

NodeTest.test("a run whose box connection drops goes on in the same session by itself", () =>
  withAgent(({ agent, box }) =>
    Effect.gen(function* () {
      yield* FakeAgent.createThread();
      yield* FakeAgent.send("Cut the checks");
      const first = yield* agent.next;
      yield* FakeAgent.send("And then this");
      box.lost = LOST;
      yield* first.fail(exited);
      const second = yield* agent.next;
      box.lost = undefined;
      NodeAssert.equal(second.input.resume, true, "it resumes rather than starts over");
      NodeAssert.equal(second.nativeThreadId, first.nativeThreadId);
      yield* FakeAgent.until("the reason", ({ turnItems }) =>
        turnItems.some((item) => item.type === "system_notice" && item.message === LOST),
      );
      yield* second.complete;
      // What waited behind the lost run is delivered after it.
      const third = yield* agent.next;
      NodeAssert.match(third.input.message.text, /And then this/);
      yield* third.complete;
      yield* FakeAgent.until(
        "every run's end",
        ({ runs }) => runs.length === 3 && runs.every((run) => run.status !== "running"),
      );
    }),
  ),
);

NodeTest.test("a message the lost agent never read is sent again", () =>
  withAgent(({ agent, box }) =>
    Effect.gen(function* () {
      yield* FakeAgent.createThread();
      yield* FakeAgent.send("Read me");
      const first = yield* agent.next;
      box.lost = LOST;
      yield* first.fail(exited, { promptDropped: true });
      const second = yield* agent.next;
      NodeAssert.match(second.input.message.text, /Read me/);
      yield* second.complete;
    }),
  ),
);

NodeTest.test("an agent that ends with its own error still fails", () =>
  withAgent(({ agent }) =>
    Effect.gen(function* () {
      yield* FakeAgent.createThread();
      yield* FakeAgent.send("Break");
      const first = yield* agent.next;
      yield* first.fail({ ...exited, message: "Claude Code process exited with code 1." });
      yield* FakeAgent.until("the failure", ({ runs }) => runs[0].status === "failed");
      yield* FakeAgent.send("Try again");
      const second = yield* agent.next;
      NodeAssert.match(second.input.message.text, /Try again/, "nothing went on by itself");
      yield* second.complete;
    }),
  ),
);
