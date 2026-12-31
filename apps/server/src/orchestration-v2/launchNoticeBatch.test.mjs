// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- node:test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FakeAgent from "../../testkit/FakeAgent.ts";

const notice = (i, outcome = "completed") =>
  FakeAgent.send(`result [${i}]`, {
    messageId: MessageId.make(`message:launch-notice:${i}`),
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome,
      summary: `worker ${i}`,
      detail: `detail ${i}`,
    },
  });

NodeTest.test("14 results during one turn become one follow-up with every report in order", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      yield* Effect.gen(function* () {
        yield* FakeAgent.createThread();
        yield* FakeAgent.send("work");
        const first = yield* agent.next;
        const results = Array.from({ length: 14 }, (_, i) => i);
        for (const i of results) yield* notice(i, i === 6 || i === 8 ? "cancelled" : "completed");
        yield* notice(13);
        const queued = yield* FakeAgent.until("queue", (p) =>
          p.runs.filter((r) => r.status === "queued"),
        );
        NodeAssert.equal(queued.length, 1);
        const stored = yield* FakeAgent.until("stored batch", (p) =>
          p.messages.find((m) => m.id === queued[0].userMessageId),
        );
        NodeAssert.equal(
          stored.notification.detail,
          results.map((i) => `detail ${i}`).join("\n\n"),
        );
        yield* first.complete;
        const next = yield* agent.next;
        NodeAssert.equal(
          next.input.message.text.split("\n\n").slice(1).join("\n\n"),
          results.map((i) => `result [${i}]`).join("\n\n"),
        );
        yield* next.complete;
      }).pipe(Effect.provide(FakeAgent.layer(agent.registry)));
    }).pipe(Effect.timeout("30 seconds"), Effect.scoped),
  ),
);

NodeTest.test(
  "a human message separates batches, and an urgent result can join the active turn",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* FakeAgent.make;
        yield* Effect.gen(function* () {
          yield* FakeAgent.createThread();
          yield* FakeAgent.send("work");
          const first = yield* agent.next;
          yield* notice(1);
          yield* FakeAgent.send("human");
          yield* notice(2);
          yield* FakeAgent.send("needs input", {
            messageId: MessageId.make("message:launch-alert:3"),
            createdBy: "agent",
            creationSource: "server",
            deliveryIntent: "auto",
            notification: {
              source: { kind: "system" },
              outcome: "failed",
              summary: "worker failed",
            },
          });
          NodeAssert.match(yield* agent.steered, /needs input/);
          const queued = yield* FakeAgent.until("queue", (p) =>
            p.runs.filter((r) => r.status === "queued"),
          );
          NodeAssert.equal(queued.length, 3);
          yield* first.complete;
        }).pipe(Effect.provide(FakeAgent.layer(agent.registry)));
      }).pipe(Effect.timeout("30 seconds"), Effect.scoped),
    ),
);
