// Reads each finished turn that hit friction with the watcher model and records papercut cards.
import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { extractFriction, finalReply } from "./friction.ts";
import * as PapercutStore from "./PapercutStore.ts";
import { buildPapercutPrompt, papercutSlug } from "./prompt.ts";

const MAX_CARDS = 3;
const EXISTING_CARDS_SHOWN = 60;

export class PapercutWatcher extends Context.Service<
  PapercutWatcher,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Reads one finished run. Costs no model call unless the run hit friction. */
    readonly observe: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  }
>()("t3/papercuts/PapercutWatcher") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const store = yield* PapercutStore.PapercutStore;

  const read = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
    });
    const events = extractFriction(turnItems);
    if (events.length === 0) return;
    if (!(yield* store.claimRun(runId))) return;
    const thread = yield* projections.getThreadShell(threadId);
    if (thread === null || thread.deletedAt !== null) return;
    const all = yield* projects.listShells();
    const own = all.find((project) => project.id === thread.projectId);
    if (own === undefined) return;
    const current = yield* settings.getSettings;
    const existing = (yield* store.list).slice(0, EXISTING_CARDS_SHOWN);
    // The watcher reads only what is in the prompt, never a checkout.
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-papercuts-" });
    const { cards } = yield* textGeneration.generatePapercuts({
      cwd,
      projectId: thread.projectId,
      modelSelection: current.papercutWatcherModel ?? current.textGenerationModelSelection,
      prompt: buildPapercutPrompt({
        project: own.title,
        projects: all.map((project) => project.title),
        events,
        reply: finalReply(turnItems),
        existing,
      }),
    });
    for (const card of cards.slice(0, MAX_CARDS)) {
      const id = papercutSlug(card.fingerprint || card.title);
      if (id === "" || card.title.trim() === "" || card.fixPrompt.trim() === "") continue;
      // The prompt's default: a cause naming no listed project belongs to the thread's own.
      const owner = all.find((project) => project.title === card.project) ?? own;
      yield* store.record(
        {
          id,
          projectId: owner.id,
          repoName: owner.title,
          title: card.title.trim(),
          whatHappened: card.whatHappened,
          whyItHappened: card.whyItHappened,
          fixPrompt: card.fixPrompt,
        },
        threadId,
      );
    }
    yield* store.setWatcherError(null);
  });

  const observe: PapercutWatcher["Service"]["observe"] = (threadId, runId) =>
    read(threadId, runId).pipe(
      Effect.scoped,
      Effect.catch((error) =>
        Effect.logWarning("papercut watcher failed", { threadId, runId, error }).pipe(
          Effect.andThen(store.setWatcherError(error.message)),
        ),
      ),
    );

  const start: PapercutWatcher["Service"]["start"] = Effect.fn("PapercutWatcher.start")(
    function* () {
      // Turns are read side by side, so a slow model never holds back the event stream.
      const reads = yield* FiberSet.make<void>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => {
          if (event.type === "thread.settled") {
            return store
              .markFixedByThread(event.threadId)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("closing papercut cards failed", { error }),
                ),
              );
          }
          if (
            event.type === "run.updated" &&
            ["completed", "failed", "interrupted"].includes(event.payload.status)
          ) {
            return FiberSet.run(reads, observe(event.threadId, event.payload.id)).pipe(
              Effect.asVoid,
            );
          }
          return Effect.void;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("papercut watcher event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return PapercutWatcher.of({ start, observe });
});

export const layer = Layer.effect(PapercutWatcher, make);
