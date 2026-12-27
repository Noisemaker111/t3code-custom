/** Deletes a thread's box once the thread is archived or deleted; the box manager saves its work first. */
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
