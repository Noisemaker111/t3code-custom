import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import type { KeptJobs } from "./BoxSync.ts";
import { InstaBoxThreadManager } from "./InstaBoxThreadManager.ts";

const LOOK_EVERY = "5 seconds";

function describe({ command, over, code, output, last }: KeptJobs["jobs"][number]): string {
  const state = !over
    ? "still runs"
    : code === null
      ? "ended, and nobody saw how"
      : `ended with exit code ${code}`;
  return [
    `- \`${command}\` ${state}.${output === null ? "" : ` Its output${output.includes("/.t3box/") ? " since then" : ""}: ${output}`}`,
    ...(over && last.trim() !== "" ? [`Its last output:\n${last.trim()}`] : []),
  ].join("\n");
}
const list = (kept: ReadonlyArray<KeptJobs>) =>
  kept.flatMap(({ jobs }) => jobs.map(describe)).join("\n");

/** For an agent that starts after a restart, before it can start the same commands again. */
export const keptJobsNote = (kept: ReadonlyArray<KeptJobs>) =>
  [
    "Commands you ran in this thread's box were not stopped when the connection to you ended, whatever else you are told about them:",
    list(kept),
    ...(kept.some(({ running }) => running)
      ? [
          "Do not start one again that still runs, and do not wait for it: T3 tells you here when it ends, also after your turn.",
        ]
      : []),
  ].join("\n");

export const endedJobsMessage = (kept: KeptJobs) =>
  `Commands that went on in this thread's box without you have ended:\n${list([kept])}`;

/** Tells a chat how the commands ended that its agent did not live to see the end of. */
export const tellEndedJobs = Effect.gen(function* () {
  const boxes = yield* InstaBoxThreadManager;
  const engine = yield* Orchestrator.OrchestratorV2;
  for (const { threadId: id, ...kept } of yield* boxes.endedJobs) {
    const threadId = ThreadId.make(id);
    yield* Effect.gen(function* () {
      const thread = yield* engine.getThreadShell(threadId);
      if (thread !== null && thread.archivedAt === null) {
        const text = endedJobsMessage(kept);
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:box-jobs:${kept.unit}`),
          threadId,
          messageId: MessageId.make(`message:box-jobs:${kept.unit}`),
          text,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "What went on in this thread's box has ended",
            detail: text,
          },
          attachments: [],
          deliveryIntent: "auto",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* boxes.toldJobs(id, kept.unit);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not tell a chat how its commands ended; trying again", {
          threadId,
          cause,
        }),
      ),
    );
  }
});

export const layer = Layer.effectDiscard(
  forkParked(tellEndedJobs.pipe(Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever)),
);
