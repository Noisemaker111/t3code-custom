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
      : `The /data filesystem holding this thread's home is nearly full: ${(freeBytes / 1024 ** 3).toFixed(1)} GiB is free.`,
    'Check the monitored filesystem with `df -h /data "$HOME"`, and check the root filesystem with `df -h / /var/tmp` before resuming writes.',
    "Otherwise run `compute clean` and inspect `du -xh --max-depth=2 ~ | sort -rh | head -20`. Reclaim only your own disposable builds, copies and downloads. Preserve uncommitted work, installed tools, swap and managed caches.",
    "Shared volume reads can use local space outside home. If cleanup cannot restore 5 GiB free on /data, record the box name and remaining space for storage recovery. Do not repeat the same cleanup.",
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
      const current = yield* boxes.confirmLowSpace(low.threadId, low);
      if (current === null) return;
      const id = `${low.threadId}:${DateTime.toEpochMillis(yield* DateTime.now)}`;
      const text = lowSpaceMessage(current);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:box-space:${id}`),
        threadId,
        messageId: MessageId.make(`message:box-space:${id}`),
        text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: current.unsaved
            ? "This thread's box is full"
            : "This thread's box is nearly full",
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
