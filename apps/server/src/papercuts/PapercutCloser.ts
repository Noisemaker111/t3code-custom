// Closes papercut cards when the thread fixing them settles.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as PapercutStore from "./PapercutStore.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const store = yield* PapercutStore.PapercutStore;
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "thread.settled"
          ? store
              .markFixedByThread(event.threadId)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("closing papercut cards failed", { error }),
                ),
              )
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("papercut event stream failed", { cause }),
        ),
      ),
    );
  }),
);
