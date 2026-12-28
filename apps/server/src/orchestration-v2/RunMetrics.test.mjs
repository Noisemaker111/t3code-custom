import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeRunOutcomeRecorder } from "./RunMetrics.ts";

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const finished = (threadId, runId, extra = {}) => ({
  event: {
    type: "run.updated",
    payload: {
      id: runId,
      threadId,
      status: "completed",
      providerInstanceId: "codex",
      modelSelection: { model: "gpt-5" },
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      ...extra,
    },
  },
});

NodeTest.test("a chat's origin is read once, and again only after a failed read", () =>
  Effect.gen(function* () {
    const reads = [];
    let broken = true;
    const { prepare } = makeRunOutcomeRecorder((threadId) => {
      reads.push(threadId);
      return broken ? Effect.fail("busy") : Effect.succeed(threadId === "child");
    });
    const delegated = (...events) =>
      prepare(events).pipe(
        Effect.map((outcomes) =>
          outcomes.map(({ attributes }) => new Map(attributes).get("delegated")),
        ),
      );
    const plain = yield* delegated(finished("child", "run-1"));
    NodeAssert.deepEqual(reads, ["child"]);
    broken = false;
    const [known] = yield* delegated(finished("child", "run-2"));
    NodeAssert.notEqual(known, plain[0]);
    NodeAssert.deepEqual(yield* delegated(finished("child", "run-3"), finished("root", "run-4")), [
      known,
      plain[0],
    ]);
    yield* delegated(
      finished("root", "run-5"),
      finished("other", "run-6", { delegatedTaskId: "t" }),
    );
    NodeAssert.deepEqual(reads, ["child", "child", "root"]);
  }).pipe(Effect.runPromise),
);
