// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProviderRuntimeRecoveryService } from "./ProviderRuntimeRecoveryService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";

const withDatabase = (use) => (file) => {
  const database = new NodeSqlite.DatabaseSync(file);
  try {
    return use(database);
  } finally {
    database.close();
  }
};

/** One server's life around `during`, in the order of serverRuntimeStartup.ts. */
const life = Effect.fnUntraced(function* (during, killed) {
  const recovery = yield* ProviderRuntimeRecoveryService;
  yield* recovery.recover;
  yield* (yield* OrchestratorV2).recoverDelegatedTasks;
  const worker = yield* Effect.forkScoped(EffectWorker.runDaemon);
  const result = yield* during;
  if (killed) {
    yield* killed;
    return result;
  }
  yield* Fiber.interrupt(worker);
  yield* recovery.prepareForShutdown;
  yield* (yield* ProviderSessionManagerV2).shutdown;
  yield* recovery.reconcile("shutdown");
  return result;
}, Effect.scoped);

/** Moves every run an hour back, as if the last restart was that long ago. */
const anHourLater = withDatabase((database) =>
  database.exec(
    `UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.requestedAt',
       strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload_json, '$.requestedAt'), '-1 hour'))`,
  ),
);

/** Servers that run one after another on the same chats. */
const withServers = (test) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restart-"));
  let file = NodePath.join(folder, "0.sqlite");
  let lives = 0;
  /** Runs one server while `during` lasts. A killed one leaves the database as it was that moment. */
  const live = Effect.fnUntraced(function* (agent, end, during) {
    lives += 1;
    const left = NodePath.join(folder, `${lives}.sqlite`);
    const killed =
      end === "kill" &&
      Effect.sync(() => withDatabase((database) => database.exec(`VACUUM INTO '${left}'`))(file));
    const result = yield* life(during, killed).pipe(
      Effect.provide(
        Layer.fresh(
          FakeAgent.layer(agent.registry, {
            databaseLayer: SqlitePersistence.layerFromPath(file).pipe(
              Layer.provide(NodeServices.layer),
            ),
            runEffectWorker: false,
            continueThreadsAfterServerUpdate: true,
          }),
        ),
      ),
    );
    if (end === "kill") file = left;
    return result;
  });
  return Effect.runPromise(
    test({ live, later: Effect.sync(() => anHourLater(file)) }).pipe(
      Effect.scoped,
      Effect.timeout("60 seconds"),
    ),
  ).finally(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
};

const working = Effect.fnUntraced(function* (agent) {
  const turn = yield* agent.next.pipe(Effect.timeoutOption("3 seconds"));
  if (turn._tag === "None") return false;
  yield* FakeAgent.until("the turn's start", ({ providerTurns }) =>
    providerTurns.some((candidate) => candidate.status === "running"),
  );
  return true;
});

const firstTurn = (agent) =>
  FakeAgent.createThread().pipe(
    Effect.andThen(FakeAgent.send("A long piece of work")),
    Effect.andThen(working(agent)),
  );

/** How many of six restarts in a row a turn outlasts that never gets to finish. */
const outlasts = (end, spaced) =>
  withServers(({ live, later }) =>
    Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      yield* live(agent, end, firstTurn(agent));
      let resumed = 0;
      while (resumed < 6) {
        if (spaced) yield* later;
        if (!(yield* live(agent, end, working(agent)))) break;
        resumed += 1;
      }
      return resumed;
    }),
  );

for (const end of ["stop", "kill"]) {
  NodeTest.test(`a long turn goes on after each of many installs (${end})`, async () => {
    NodeAssert.equal(await outlasts(end, true), 6);
  });

  NodeTest.test(`a chat cut again while it was still coming back does come back (${end})`, () =>
    withServers(({ live }) =>
      Effect.gen(function* () {
        const agent = yield* FakeAgent.make;
        yield* live(agent, end, firstTurn(agent));
        yield* agent.room.close;
        yield* live(
          agent,
          end,
          FakeAgent.until("the second start", ({ runs }) => runs.at(-1).status === "starting"),
        );
        yield* agent.room.open;
        NodeAssert.equal(yield* live(agent, end, working(agent)), true);
      }),
    ),
  );
}

NodeTest.test("a turn that takes the server down each time is left alone", async () => {
  NodeAssert.equal(await outlasts("kill", false), 3);
});
