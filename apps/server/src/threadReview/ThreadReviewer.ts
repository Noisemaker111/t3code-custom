/**
 * The one background pass over agent work. When a thread settles, is archived, or reaches a
 * compaction or handoff, everything since its last review is read by the background model and
 * sorted into memories, papercuts, stale docs and issues. A per-thread cursor in SQLite means each
 * item is reviewed once; a pass the model could not finish resumes there.
 */
import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundModel from "../backgroundModel/BackgroundModel.ts";
import { startLocalBackgroundModelIfInstalled } from "../backgroundModel/LocalModelLauncher.ts";
import * as SemanticMemory from "../memory/SemanticMemory.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PapercutIssues from "../papercuts/PapercutIssues.ts";
import * as PapercutStore from "../papercuts/PapercutStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { cardSlug, ReviewOutput, statedByUser } from "./prompt.ts";
import { distillTranscript, type DistilledTranscript } from "./transcript.ts";

const MODEL_TIMEOUT = "2 minutes";
/** The model server may still be starting. */
const RETRY = Schedule.exponential("1 minute", 4).pipe(Schedule.upTo({ times: 3 }));

export class ThreadReviewer extends Context.Service<
  ThreadReviewer,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Reviews the thread's unreviewed items up to `upTo`, or to its latest. Never fails: a
     * failure is shown with the cards, and the cursor stays before what was not reviewed.
     */
    readonly review: (threadId: ThreadId, upTo?: number) => Effect.Effect<void>;
  }
>()("t3/threadReview/ThreadReviewer") {}

/** The position to review up to when this event is a settle, archive or context seam. */
export function reviewPoint(
  event: OrchestrationV2DomainEvent,
): { readonly upTo?: number } | undefined {
  if (event.type === "thread.settled" || event.type === "thread.archived") return {};
  if (
    event.type === "turn-item.updated" &&
    (event.payload.type === "compaction" || event.payload.type === "handoff") &&
    event.payload.status === "completed"
  ) {
    return { upTo: event.payload.ordinal };
  }
  return undefined;
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const model = yield* BackgroundModel.BackgroundModel;
  const memory = yield* SemanticMemory.SemanticMemory;
  const store = yield* PapercutStore.PapercutStore;
  const issues = yield* PapercutIssues.PapercutIssues;
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const locks = new Map<ThreadId, Semaphore.Semaphore>();

  const lockFor = (threadId: ThreadId) => {
    let lock = locks.get(threadId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(threadId, lock);
    }
    return lock;
  };

  const cursor = (threadId: ThreadId) =>
    sql<{ reviewed: number; requested: number }>`SELECT reviewed_position AS "reviewed",
      requested_position AS "requested" FROM thread_review_cursors WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0] ?? { reviewed: -1, requested: -1 }),
    );
  const advance = (threadId: ThreadId, position: number) =>
    sql`UPDATE thread_review_cursors SET reviewed_position = ${position}
      WHERE thread_id = ${threadId} AND reviewed_position < ${position}`;

  const reviewDigest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    distilled: DistilledTranscript,
    context: {
      readonly own: {
        readonly id: PapercutStore.PapercutSighting["projectId"];
        readonly title: string;
      };
      readonly all: ReadonlyArray<{
        readonly id: PapercutStore.PapercutSighting["projectId"];
        readonly title: string;
      }>;
    },
  ) {
    const settings = yield* settingsService.getSettings;
    const reply = yield* model.review({
      project: context.own.title,
      digest: distilled.digest,
      schema: ReviewOutput,
      timeout: MODEL_TIMEOUT,
    });
    const notes = yield* memory.remember(
      reply.value.memories.map((note) => ({
        note,
        statedByUser: statedByUser(note.replace(/^rule(\([^)]*\))?:/i, ""), distilled.humanText),
      })),
    );
    const found = [
      ...reply.value.papercuts.map((card) => ({ ...card, category: "papercut" as const })),
      ...reply.value.staleDocs.map((card) => ({ ...card, category: "stale_doc" as const })),
      ...reply.value.issues.map((card) => ({ ...card, category: "issue" as const })),
    ];
    let cards = 0;
    for (const card of found) {
      const id = cardSlug(card.title);
      if (id === "" || card.problem.trim() === "") continue;
      // A place naming another project belongs to it; otherwise the thread's own.
      const owner =
        context.all.find((project) => card.where.includes(project.title)) ?? context.own;
      const added = yield* store.record(
        {
          id,
          category: card.category,
          projectId: owner.id,
          repoName: owner.title,
          target: card.where.trim(),
          title: card.title.trim(),
          whatHappened: card.problem,
          whyItHappened: card.fix,
          fixPrompt: `${card.fix}\n\nProblem: ${card.problem}\nWhere: ${card.where}\nCheck it against the source thread first. Verify the fix and land it with \`door\`.`,
        },
        threadId,
      );
      cards++;
      if (added && card.category === "issue" && settings.papercutAutoIssues) {
        yield* issues
          .create(id)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("filing an issue for a new card failed", { id, error }),
            ),
          );
      }
    }
    yield* store.setClassifier({ model: reply.model, millis: reply.millis });
    yield* Effect.logInfo("thread review", {
      threadId,
      model: reply.model,
      millis: reply.millis,
      chars: distilled.digest.length,
      notes,
      cards,
    });
  });

  const drain = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { reviewed, requested } = yield* cursor(threadId);
    if (reviewed >= requested) return;
    const thread = yield* projections.getThreadShell(threadId);
    const all = yield* projects.listShells();
    const own = all.find((project) => project.id === thread?.projectId);
    if (thread === null || thread.deletedAt !== null || own === undefined) {
      yield* advance(threadId, requested);
      return;
    }
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    const slice = turnItems.filter((item) => item.ordinal > reviewed && item.ordinal <= requested);
    const distilled = distillTranscript({
      project: own.title,
      title: thread.title,
      items: slice,
    });
    if (distilled.hasWork && distilled.digest !== "") {
      yield* reviewDigest(threadId, distilled, { own, all });
    }
    yield* advance(threadId, Math.max(requested, distilled.lastOrdinal));
  });

  const resume = (threadId: ThreadId) =>
    lockFor(threadId)
      .withPermit(drain(threadId))
      .pipe(
        Effect.tapError((error) =>
          store.setClassifierError(error.message).pipe(
            Effect.andThen(
              Effect.logWarning("thread review did not finish", {
                threadId,
                error: error.message,
              }),
            ),
          ),
        ),
        Effect.retry(RETRY),
        Effect.catchCause((cause) =>
          Effect.logWarning("thread review gave up until the next seam", { threadId, cause }),
        ),
      );

  const review: ThreadReviewer["Service"]["review"] = Effect.fn("ThreadReviewer.review")(
    function* (threadId, upTo) {
      if (!(yield* settingsService.getSettings).threadReview) return;
      const position =
        upTo ??
        (yield* projections.getThreadRecords(threadId, ["turnItems"])).turnItems.reduce(
          (latest, item) => Math.max(latest, item.ordinal),
          -1,
        );
      yield* sql`INSERT INTO thread_review_cursors (thread_id, reviewed_position, requested_position)
        VALUES (${threadId}, -1, ${position})
        ON CONFLICT (thread_id) DO UPDATE SET
          requested_position = MAX(requested_position, excluded.requested_position)`;
      yield* resume(threadId);
    },
    Effect.catchCause((cause) => Effect.logWarning("starting a thread review failed", { cause })),
  );

  const start: ThreadReviewer["Service"]["start"] = Effect.fn("ThreadReviewer.start")(function* () {
    yield* startLocalBackgroundModelIfInstalled.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    // Reviews run side by side, so a slow model never holds back the event stream.
    const reviews = yield* FiberSet.make<void>();
    // Reviews a restart or an unavailable model left unfinished.
    yield* forkParked(
      sql<{ threadId: ThreadId }>`SELECT thread_id AS "threadId" FROM thread_review_cursors
          WHERE requested_position > reviewed_position`.pipe(
        Effect.flatMap(
          Effect.forEach((row) => FiberSet.run(reviews, resume(row.threadId)), { discard: true }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("resuming thread reviews failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const point = reviewPoint(event);
        if (point === undefined) return Effect.void;
        const closeCards =
          event.type === "thread.settled"
            ? store
                .markFixedByThread(event.threadId)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("closing papercut cards failed", { error }),
                  ),
                )
            : Effect.void;
        return closeCards.pipe(
          Effect.andThen(FiberSet.run(reviews, review(event.threadId, point.upTo))),
          Effect.asVoid,
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread review event stream failed", { cause }),
        ),
      ),
    );
  });

  return ThreadReviewer.of({ start, review });
});

export const layer = Layer.effect(ThreadReviewer, make);
