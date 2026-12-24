import {
  isCompactionCommandMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as SemanticMemory from "./SemanticMemory.ts";

const MAX_TRANSCRIPT_CHARS = 14_000;
const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)} […]`;
const tail = (text: string, max: number) => (text.length <= max ? text : `[…] ${text.slice(-max)}`);

/** A run in brief: what was asked, what was said, and what the commands showed. */
export const runTranscript = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
  const lines = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [`USER: ${clip(item.text, 2_000)}`];
      case "assistant_message":
        return [`AGENT: ${clip(item.text, 1_500)}`];
      case "command_execution": {
        const failed = item.exitCode !== undefined && item.exitCode !== 0;
        return [
          `$ ${clip(item.input, 300)}${failed ? ` (exit ${item.exitCode})` : ""}\n${tail(item.output ?? "", 400)}`,
        ];
      }
      case "user_input_request":
        return item.questionAnswer === undefined
          ? []
          : [`USER ANSWERED: ${clip(JSON.stringify(item.questionAnswer), 600)}`];
      case "file_change":
        return [`EDITED ${item.fileName}`];
      default:
        return [];
    }
  });
  // The end of a run holds its conclusions; the start holds the request.
  const text = lines.join("\n");
  return text.length <= MAX_TRANSCRIPT_CHARS
    ? text
    : `${text.slice(0, 2_000)}\n[…]\n${text.slice(2_000 - MAX_TRANSCRIPT_CHARS)}`;
};

/** Reads each completed run back and saves what it found out, off the turn's path. */
export const start = Effect.fn("SemanticMemoryReactor.start")(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const memory = yield* SemanticMemory.SemanticMemory;
  const seen = new Set<RunId>();

  const learnFrom = Effect.fnUntraced(function* (
    event: Extract<OrchestrationV2DomainEvent, { type: "run.updated" }>,
  ) {
    const run = event.payload;
    const { thread, turnItems, messages } = yield* projections.getThreadRecords(
      event.threadId,
      ["turnItems", "messages"],
      { turnItemRunIds: [run.id], messageIds: [run.userMessageId] },
    );
    const request = messages.find((message) => message.id === run.userMessageId);
    if (request !== undefined && isCompactionCommandMessage(request)) return;
    // A run stopped before the agent said or did anything has found nothing out.
    if (
      !turnItems.some(
        (item) => item.type === "command_execution" || item.type === "assistant_message",
      )
    ) {
      return;
    }
    const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
    if (project === undefined) return;
    yield* memory.learn({
      project: project.title,
      cwd: thread.worktreePath ?? project.workspaceRoot,
      transcript: runTranscript(turnItems.toSorted((a, b) => a.ordinal - b.ordinal)),
    });
  });

  yield* forkParked(
    Stream.runForEach(engine.streamDomainEvents, (event) => {
      if (event.type !== "run.updated" || event.payload.status !== "completed") return Effect.void;
      if (seen.has(event.payload.id)) return Effect.void;
      seen.add(event.payload.id);
      return learnFrom(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reading a finished run for memory failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
        Effect.forkScoped,
      );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("memory event stream failed", { cause })),
    ),
  );
});
