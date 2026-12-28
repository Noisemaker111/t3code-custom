import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";

const { threadId } = FakeAgent;

/** Sends a brief to a new chat, then `second` while its worktree is still being made. */
const sendDuringSetup = Effect.fn("MessageDuringSetup.sendDuringSetup")(function* (agent, second) {
  const orchestrator = yield* OrchestratorV2;
  yield* FakeAgent.createThread();
  yield* FakeAgent.send("/goal The brief", {
    dispatchMode: { type: "defer_start", workspaceStrategy: { type: "worktree", baseRef: "main" } },
  });
  const runId = yield* FakeAgent.until("setup", ({ runs }) => runs[0]?.id);
  yield* second(runId);
  yield* FakeAgent.until("the message to wait", ({ runs }) => runs.length === 2);
  yield* FakeAgent.until("setup to go on", ({ runs }) => runs[0].status === "preparing");
  yield* orchestrator.dispatch({
    type: "thread.metadata.update",
    commandId: "command:setup:bind",
    threadId,
    branch: "t3/setup",
    worktreePath: NodeOS.tmpdir(),
  });
  yield* orchestrator.dispatch({
    type: "prepared-run.release",
    commandId: "command:setup:release",
    threadId,
    runId,
  });
  const first = yield* agent.next;
  NodeAssert.match(first.input.message.text, /The brief/);
  return first;
});

const check = (name, program) =>
  NodeTest.test(name, () =>
    Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      yield* program(agent).pipe(Effect.provide(FakeAgent.layer(agent.registry)));
    }).pipe(Effect.timeout("15 seconds"), Effect.scoped, Effect.runPromise),
  );

for (const deliveryIntent of ["auto", "steer", "restart"]) {
  check(
    `a second message (${deliveryIntent}) waits for setup, then joins the brief's turn`,
    (agent) =>
      Effect.gen(function* () {
        yield* sendDuringSetup(agent, () => FakeAgent.send("One more thing", { deliveryIntent }));
        NodeAssert.match(yield* agent.steered, /One more thing/);
      }),
  );
}

for (const deliveryIntent of ["auto", "restart", undefined]) {
  check(`a second goal (${deliveryIntent ?? "queued"}) waits for setup and then runs`, (agent) =>
    Effect.gen(function* () {
      const first = yield* sendDuringSetup(agent, () =>
        FakeAgent.send("/goal A second goal", deliveryIntent && { deliveryIntent }),
      );
      if (deliveryIntent === undefined) yield* first.complete;
      NodeAssert.match((yield* agent.next).input.message.text, /A second goal/);
    }),
  );
}

check("a waiting goal sent now does not stop the setup either", (agent) =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    yield* sendDuringSetup(agent, (targetRunId) =>
      Effect.gen(function* () {
        yield* FakeAgent.send("/goal A second goal");
        const queuedRunId = yield* FakeAgent.until("the queue", ({ runs }) => runs[1]?.id);
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: "command:setup:promote",
          threadId,
          queuedRunId,
          targetRunId,
        });
      }),
    );
    NodeAssert.match((yield* agent.next).input.message.text, /A second goal/);
  }),
);
