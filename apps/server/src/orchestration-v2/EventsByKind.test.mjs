import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(SqlitePersistence.layerMemory),
);

NodeTest.test("a listener gets the kinds it named, stored and live, once and in order", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerInstanceId = ProviderInstanceId.make("codex");
    const thread = (name) => ({
      id: ThreadId.make(name),
      projectId: ProjectId.make("project"),
      title: name,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: ThreadId.make(name),
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    });
    const write = (...events) =>
      sink.write({
        events: events.map(([type, name]) => ({
          id: EventId.make(`${type}:${name}`),
          type,
          threadId: ThreadId.make(name),
          occurredAt: now,
          payload: {
            ...thread(name),
            ...(type === "thread.deleted" ? { deletedAt: now } : {}),
            ...(type === "thread.archived" ? { archivedAt: now } : {}),
          },
        })),
      });
    const listen = (input, count) =>
      sink.stream(input).pipe(
        Stream.map(({ event }) => `${event.type}:${event.threadId}`),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
        Effect.forkScoped({ startImmediately: true }),
      );

    yield* write(["thread.created", "a"], ["thread.archived", "a"]);
    const ended = yield* listen({ eventTypes: ["thread.archived", "thread.deleted"] }, 4);
    // The same kinds in another order share a channel; one kind alone has its own.
    const again = yield* listen({ eventTypes: ["thread.deleted", "thread.archived"] }, 4);
    const created = yield* listen({ eventTypes: ["thread.created"], afterSequence: 1 }, 2);
    const all = yield* listen({}, 7);
    for (let i = 0; i < 50; i += 1) yield* Effect.yieldNow;
    yield* write(["thread.created", "b"], ["thread.deleted", "a"]);
    yield* write(["thread.archived", "b"], ["thread.created", "c"], ["thread.deleted", "b"]);

    const expected = ["archived:a", "deleted:a", "archived:b", "deleted:b"];
    const wanted = expected.map((event) => `thread.${event}`);
    NodeAssert.deepEqual(yield* Fiber.join(ended), wanted);
    NodeAssert.deepEqual(yield* Fiber.join(again), wanted);
    NodeAssert.deepEqual(yield* Fiber.join(created), ["thread.created:b", "thread.created:c"]);
    NodeAssert.equal((yield* Fiber.join(all)).length, 7);
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.timeout("20 seconds"), Effect.runPromise),
);
