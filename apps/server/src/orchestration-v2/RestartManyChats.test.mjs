// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const CHATS = 24;
const WITHOUT_BOX = 5;
const threads = Array.from({ length: CHATS }, (_, index) => `thread:chat-${index}`);
const withoutBox = new Set(threads.slice(0, WITHOUT_BOX));

/** Takes the next `count` turns, or as many as start in 30 seconds. */
const take = Effect.fnUntraced(function* (agent, count) {
  const started = new Set();
  yield* Effect.gen(function* () {
    while (started.size < count) started.add((yield* agent.next).input.threadId);
  }).pipe(Effect.timeoutOption("30 seconds"));
  return started;
});

const restarted = Effect.fnUntraced(function* (folder) {
  const server = (agent, file, during) =>
    during.pipe(
      Effect.provide(
        Layer.fresh(
          FakeAgent.layer(agent.registry, {
            databaseLayer: SqlitePersistence.layerFromPath(NodePath.join(folder, file)).pipe(
              Layer.provide(NodeServices.layer),
            ),
            recoverOnStartup: true,
            continueThreadsAfterServerUpdate: true,
          }),
        ),
      ),
    );
  const before = yield* FakeAgent.makeWith({ perThread: true });
  yield* server(
    before,
    "before.sqlite",
    Effect.gen(function* () {
      for (const threadId of threads) {
        yield* FakeAgent.createThread({ commandId: `command:create:${threadId}`, threadId });
        yield* FakeAgent.send(`Work in ${threadId}`, { threadId });
      }
      NodeAssert.equal((yield* take(before, CHATS)).size, CHATS);
      const database = new NodeSqlite.DatabaseSync(NodePath.join(folder, "before.sqlite"));
      // A killed server leaves the database as it was that moment.
      database.exec(`VACUUM INTO '${NodePath.join(folder, "after.sqlite")}'`);
      database.close();
    }),
  );
  // Connecting takes long, so each is still at it when the last one begins.
  const allConnecting = yield* Latch.make();
  let connecting = 0;
  const connect = Effect.suspend(() => {
    connecting += 1;
    return connecting === CHATS - WITHOUT_BOX ? allConnecting.open : Effect.void;
  }).pipe(Effect.andThen(allConnecting.await));
  const after = yield* FakeAgent.makeWith({
    perThread: true,
    opening: (threadId) => (withoutBox.has(threadId) ? Effect.never : connect),
  });
  return yield* server(after, "after.sqlite", take(after, CHATS - WITHOUT_BOX).pipe(Effect.timed));
}, Effect.scoped);

NodeTest.test("after a restart every chat with a box is back in 30 seconds", async (context) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-many-"));
  try {
    const [elapsed, back] = await Effect.runPromise(restarted(folder));
    context.diagnostic(`${back.size} of ${CHATS - WITHOUT_BOX} back after ${elapsed}`);
    NodeAssert.equal(back.size, CHATS - WITHOUT_BOX);
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
});
