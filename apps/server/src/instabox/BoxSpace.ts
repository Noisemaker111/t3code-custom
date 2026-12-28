import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import type { BoxLowSpace } from "./BoxConnection.ts";
import { InstaBoxThreadManager } from "./InstaBoxThreadManager.ts";

const LOOK_EVERY = "5 seconds";

export const lowSpaceMessage = ({ freeBytes, unsaved }: BoxLowSpace) =>
  [
    unsaved
      ? "The disk of this thread's box is full, so your work since the last save is only in the box."
      : `The disk of this thread's box is nearly full: ${(freeBytes / 1024 ** 3).toFixed(1)} GB is free.`,
    "Free at least 3 GB before anything else: see what is large with `du -xh --max-depth=2 ~ | sort -rh | head -20`, then delete your own old builds, copies and downloads. Never delete work that is not committed. Then go on.",
  ].join("\n");

/** Tells the agent of a box that is nearly full, while it can still act, and one whose work is stuck. */
export const tellLowSpace = Effect.gen(function* () {
  const boxes = yield* InstaBoxThreadManager;
  const engine = yield* Orchestrator.OrchestratorV2;
  for (const low of yield* boxes.lowOnSpace) {
    const threadId = ThreadId.make(low.threadId);
    yield* Effect.gen(function* () {
      const thread = yield* engine.getThreadShell(threadId);
      if (thread === null || thread.archivedAt !== null) return;
      const id = `${low.threadId}:${DateTime.toEpochMillis(yield* DateTime.now)}`;
      const text = lowSpaceMessage(low);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:box-space:${id}`),
        threadId,
        messageId: MessageId.make(`message:box-space:${id}`),
        text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: low.unsaved ? "This thread's box is full" : "This thread's box is nearly full",
          detail: text,
        },
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not tell a chat that its box is nearly full", { threadId, cause }),
      ),
    );
  }
});

export const layer = Layer.effectDiscard(
  forkParked(tellLowSpace.pipe(Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever)),
);
