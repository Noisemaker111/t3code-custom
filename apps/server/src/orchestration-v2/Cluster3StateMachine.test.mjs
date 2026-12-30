// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodeTest from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CodexProviderCapabilities,
  CommandId,
  EventId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FakeAgent from "../../testkit/FakeAgent.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const storageLayer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

NodeTest.test(
  "prepareProgress turn-item.updated survives guarded-upsert fallback without last_insert_rowid() crash",
  () =>
    Effect.gen(function* () {
      const eventStore = yield* EventStore.EventStoreV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:cluster3-rowid");
      const runId = RunId.make("run:cluster3-rowid");
      const nodeId = NodeId.make("node:cluster3-rowid");
      const providerThreadId = ProviderThreadId.make("provider-thread:cluster3-rowid");
      const itemId = TurnItemId.make("turn-item:cluster3-rowid");
      const providerInstanceId = ProviderInstanceId.make("codex");

      const makeItem = (eventId, ordinal, title, updatedAt) => ({
        id: EventId.make(eventId),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId,
        providerInstanceId,
        occurredAt: updatedAt,
        payload: {
          id: itemId,
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          type: "command_execution",
          status: "running",
          title,
          input: "echo hi",
          output: "",
          exitCode: null,
          startedAt: now,
          completedAt: null,
          updatedAt,
        },
      });

      const first = makeItem("event:cluster3-rowid:1", 1, "first", now);
      yield* projectionStore.apply(first);

      // Different ordinal triggers the guarded-upsert conflict WHERE failure (changes() = 0),
      // so the second statement runs the SELECT ... WHERE changes() = 0 fallback.
      // With last_insert_rowid(), any intervening insert would return NULL / wrong payload.
      const secondTime = DateTime.add(now, { seconds: 1 });
      const second = makeItem("event:cluster3-rowid:2", 2, "second", secondTime);
      const prepared = yield* eventStore.prepareProgressInsert(second);
      const projections = yield* projectionStore.prepareProgress(second, prepared.payloadJson);
      yield* sql.batch([prepared.statement, ...projections]);

      const rows = yield* sql`
        SELECT ordinal, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId}
      `;
      NodeAssert.equal(rows.length, 1);
      NodeAssert.equal(rows[0].ordinal, 2);
      const payload = JSON.parse(rows[0].payload_json);
      NodeAssert.equal(payload.title, "second");
      NodeAssert.equal(payload.ordinal, 2);
    }).pipe(Effect.provide(storageLayer), Effect.runPromise),
);

NodeTest.test(
  "provider-session.detached marks session stopped only when its last binding is removed",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const detachedAt = DateTime.add(now, { seconds: 5 });
      const providerInstanceId = ProviderInstanceId.make("codex");
      const sessionId = ProviderSessionId.make("session:cluster3-detach");
      const threadA = ThreadId.make("thread:cluster3-detach:a");
      const threadB = ThreadId.make("thread:cluster3-detach:b");
      const sessionPayload = {
        id: sessionId,
        driver: "codex",
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: "gpt-5",
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:cluster3-detach:attach-a"),
        type: "provider-session.attached",
        threadId: threadA,
        driver: "codex",
        providerInstanceId,
        occurredAt: now,
        payload: sessionPayload,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:cluster3-detach:attach-b"),
        type: "provider-session.attached",
        threadId: threadB,
        driver: "codex",
        providerInstanceId,
        occurredAt: now,
        payload: sessionPayload,
      });

      // Detaching one of two bound threads leaves the shared session ready.
      yield* projectionStore.apply({
        id: EventId.make("event:cluster3-detach:detach-a"),
        type: "provider-session.detached",
        threadId: threadA,
        driver: "codex",
        providerInstanceId,
        occurredAt: detachedAt,
        payload: { providerSessionId: sessionId, detachedAt },
      });
      const afterFirst = yield* sql`
        SELECT status FROM orchestration_v2_projection_provider_sessions
        WHERE provider_session_id = ${sessionId}
      `;
      NodeAssert.equal(afterFirst[0]?.status, "ready");

      // Detaching the final binding marks the session stopped in the projection row.
      yield* projectionStore.apply({
        id: EventId.make("event:cluster3-detach:detach-b"),
        type: "provider-session.detached",
        threadId: threadB,
        driver: "codex",
        providerInstanceId,
        occurredAt: detachedAt,
        payload: { providerSessionId: sessionId, detachedAt },
      });
      const afterSecond = yield* sql`
        SELECT status, payload_json FROM orchestration_v2_projection_provider_sessions
        WHERE provider_session_id = ${sessionId}
      `;
      NodeAssert.equal(afterSecond[0]?.status, "stopped");
      NodeAssert.equal(JSON.parse(afterSecond[0].payload_json).status, "stopped");
    }).pipe(Effect.provide(storageLayer), Effect.runPromise),
);

NodeTest.test(
  "archiving a thread with a running run cancels it cleanly before detaching",
  { timeout: 20_000 },
  () =>
    Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      yield* Effect.gen(function* () {
        yield* FakeAgent.createThread({ worktreePath: NodeOS.tmpdir(), branch: "t3/work" });
        yield* FakeAgent.send("Long running task");
        yield* agent.next;
        yield* FakeAgent.until("run is running", ({ runs }) => runs[0]?.status === "running");

        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          commandId: CommandId.make("command:cluster3-archive"),
          type: "thread.archive",
          threadId: FakeAgent.threadId,
        });

        const projection = yield* ProjectionStore.ProjectionStoreV2.use((store) =>
          store.getThreadProjection(FakeAgent.threadId),
        );
        NodeAssert.ok(projection.thread.archivedAt !== null);
        NodeAssert.equal(projection.runs[0]?.status, "cancelled");
        NodeAssert.equal(projection.attempts[0]?.status, "cancelled");
      }).pipe(Effect.provide(FakeAgent.layer(agent.registry, { restoresWorktrees: true })));
    }).pipe(Effect.timeout("15 seconds"), Effect.scoped, Effect.runPromise),
);
