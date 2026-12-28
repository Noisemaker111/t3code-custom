/**
 * Tells the box manager what it needs to know about threads: which are archived or deleted, so that their
 * boxes go once their work is saved, and when a person last wrote in one, so that it need not wait.
 */
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import { InstaBoxThreadManager } from "./InstaBoxThreadManager.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const boxes = yield* InstaBoxThreadManager;
    if (!boxes.enabled) return;
    const engine = yield* Orchestrator.OrchestratorV2;
    boxes.onWrittenAt((threadId) =>
      engine.getThreadShell(ThreadId.make(threadId)).pipe(
        Effect.map((shell) =>
          shell?.latestUserAuthoredMessageAt
            ? DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt)
            : null,
        ),
        Effect.catch((error) =>
          Effect.logError("Could not look up who writes in a thread that needs a box", {
            threadId,
            detail: error.message,
          }).pipe(Effect.as(null)),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type !== "thread.archived" && event.type !== "thread.deleted") return Effect.void;
        const reason = event.type === "thread.archived" ? "archived" : "deleted";
        // Saving and deleting take seconds, and later threads must not wait for it.
        return boxes.retire(event.threadId, reason).pipe(Effect.forkScoped, Effect.asVoid);
      }).pipe(
        Effect.catchCause((cause) => Effect.logError("Box deletion stopped", { cause })),
        Effect.scoped,
      ),
    );
  }),
);
