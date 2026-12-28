import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

const { threadId } = FakeAgent;

const send = (text, mode) =>
  ThreadManagementService.use((threads) =>
    threads.sendToThread({
      projectId: "project:fake-agent",
      threadId,
      commandId: `command:send:${text}`,
      messageId: `message:send:${text}`,
      text,
      attachments: [],
      mode,
      createdBy: "agent",
      creationSource: "mcp",
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "1 second",
      orElse: () => Effect.die(new Error(`sending "${text}" (${mode}) did not return`)),
    }),
  );

for (const mode of ["auto", "steer", "restart", "queue"]) {
  NodeTest.test(
    `sending (${mode}) to a chat in the line for a box returns at once`,
    { timeout: 20_000 },
    () =>
      Effect.gen(function* () {
        const agent = yield* FakeAgent.make;
        yield* Effect.gen(function* () {
          yield* FakeAgent.createThread({ worktreePath: NodeOS.tmpdir(), branch: "t3/work" });
          // Its agent cannot start: the chat stands in the line for a box.
          yield* agent.room.close;
          yield* FakeAgent.send("The brief");
          yield* FakeAgent.until("the start", ({ runs }) => runs[0]?.status === "starting");
          yield* send("one", mode);
          yield* send("two", mode);
          yield* send("three", "auto");
          yield* agent.room.open;
          const turn = yield* agent.next;
          NodeAssert.ok(turn.input.message.text.length > 0);
        }).pipe(Effect.provide(FakeAgent.layer(agent.registry, { restoresWorktrees: true })));
      }).pipe(Effect.timeout("15 seconds"), Effect.scoped, Effect.runPromise),
  );
}
