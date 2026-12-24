import {
  type EnvironmentId,
  PapercutCard,
  PapercutError,
  type PapercutSnapshot,
  type PapercutUpdateInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** A card as thread review found it in one thread. */
export interface PapercutSighting {
  readonly id: string;
  readonly category: PapercutCard["category"];
  /** The stale doc or CLI, or where the problem sits; may be empty. */
  readonly target: string;
  readonly projectId: ProjectId;
  readonly repoName: string;
  readonly title: string;
  readonly whatHappened: string;
  readonly whyItHappened: string;
  readonly fixPrompt: string;
}

export class PapercutStore extends Context.Service<
  PapercutStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<PapercutCard>, PapercutError>;
    /** The current snapshot, then a new one after every change. */
    readonly changes: Stream.Stream<PapercutSnapshot, PapercutError>;
    /** Adds a card, or counts another hit of the same fingerprint; true when it is new. */
    readonly record: (
      sighting: PapercutSighting,
      threadId: ThreadId,
    ) => Effect.Effect<boolean, PapercutError>;
    readonly setIssueUrl: (id: string, url: string) => Effect.Effect<void, PapercutError>;
    readonly update: (input: PapercutUpdateInput) => Effect.Effect<void, PapercutError>;
    /** Marks a card fixing before its thread launches, so a second click cannot launch another. */
    readonly claimFix: (
      id: string,
      fixPrompt: string | undefined,
    ) => Effect.Effect<PapercutCard, PapercutError>;
    readonly setFixThread: (
      id: string,
      threadId: ThreadId,
      environmentId: EnvironmentId | null,
    ) => Effect.Effect<void, PapercutError>;
    readonly releaseFix: (id: string) => Effect.Effect<void, PapercutError>;
    /** A settled fix thread closes its cards. */
    readonly markFixedByThread: (threadId: ThreadId) => Effect.Effect<void, PapercutError>;
    /** The last model call of thread review that answered; clears the error. */
    readonly setClassifier: (run: {
      readonly model: string;
      readonly millis: number;
    }) => Effect.Effect<void>;
    readonly setClassifierError: (error: string) => Effect.Effect<void>;
  }
>()("t3/papercuts/PapercutStore") {}

const Row = Schema.Struct({
  ...PapercutCard.fields,
  sourceThreadIds: Schema.fromJsonString(PapercutCard.fields.sourceThreadIds),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeThreadIds = Schema.encodeEffect(Row.fields.sourceThreadIds);
const failed = (cause: unknown) =>
  new PapercutError({ message: `Papercut storage failed: ${String(cause)}` });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changed = yield* PubSub.sliding<void>(1);
  const classifier = yield* Ref.make<Pick<PapercutSnapshot, "watcherError" | "classifier">>({
    watcherError: null,
    classifier: null,
  });
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const publish = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  const columns =
    sql.literal(`id, category, target, issue_url AS "issueUrl", project_id AS "projectId", repo_name AS "repoName", title,
    what_happened AS "whatHappened", why_it_happened AS "whyItHappened", fix_prompt AS "fixPrompt",
    status, occurrences, source_thread_ids AS "sourceThreadIds", fix_thread_id AS "fixThreadId",
    fix_environment_id AS "fixEnvironmentId", created_at AS "createdAt", updated_at AS "updatedAt"`);
  const find = (id: string) =>
    sql`SELECT ${columns} FROM papercut_cards WHERE id = ${id}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.map((rows) => rows[0]),
    );

  const list = sql`SELECT ${columns} FROM papercut_cards ORDER BY updated_at DESC`.pipe(
    Effect.flatMap(decodeRows),
    Effect.mapError(failed),
  );
  const snapshot = Effect.all({ cards: list, state: Ref.get(classifier) }).pipe(
    Effect.map(({ cards, state }) => ({ cards, ...state })),
  );

  const write = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.mapError(failed),
      Effect.tap(() => publish),
    );

  const record = Effect.fn("PapercutStore.record")(
    function* (sighting: PapercutSighting, threadId: ThreadId) {
      const at = yield* now;
      const card = yield* find(sighting.id);
      if (card === undefined) {
        yield* sql`INSERT INTO papercut_cards ${sql.insert({
          id: sighting.id,
          category: sighting.category,
          target: sighting.target,
          project_id: sighting.projectId,
          repo_name: sighting.repoName,
          title: sighting.title,
          what_happened: sighting.whatHappened,
          why_it_happened: sighting.whyItHappened,
          fix_prompt: sighting.fixPrompt,
          status: "open",
          occurrences: 1,
          source_thread_ids: yield* encodeThreadIds([threadId]),
          created_at: at,
          updated_at: at,
        })}`;
        return true;
      }
      const sources = [...card.sourceThreadIds.filter((id) => id !== threadId), threadId];
      // Hit again after a fix: the fix did not hold. A dismissed card stays dismissed.
      const reopen = card.status === "fixed";
      yield* sql`UPDATE papercut_cards SET
        occurrences = occurrences + 1,
        source_thread_ids = ${yield* encodeThreadIds(sources.slice(-20))},
        what_happened = ${sighting.whatHappened},
        status = ${reopen ? "open" : card.status},
        fix_thread_id = ${reopen ? null : card.fixThreadId},
        fix_environment_id = ${reopen ? null : card.fixEnvironmentId},
        updated_at = ${at}
        WHERE id = ${card.id}`;
      return false;
    },
    sql.withTransaction,
    write,
  );

  const update = Effect.fn("PapercutStore.update")(function* ({
    id,
    status,
    fixPrompt,
  }: PapercutUpdateInput) {
    const at = yield* now;
    yield* sql`UPDATE papercut_cards SET
      status = COALESCE(${status ?? null}, status),
      fix_prompt = COALESCE(${fixPrompt ?? null}, fix_prompt),
      updated_at = ${at}
      WHERE id = ${id}`;
  }, write);

  const claimFix = Effect.fn("PapercutStore.claimFix")(function* (
    id: string,
    fixPrompt: string | undefined,
  ) {
    const at = yield* now;
    const claimed = yield* sql`UPDATE papercut_cards SET
      status = 'fixing', fix_prompt = COALESCE(${fixPrompt ?? null}, fix_prompt),
      fix_thread_id = NULL, fix_environment_id = NULL, updated_at = ${at}
      WHERE id = ${id} AND status <> 'fixing' RETURNING id`.pipe(Effect.mapError(failed));
    const card = claimed.length > 0 ? yield* find(id).pipe(Effect.mapError(failed)) : undefined;
    if (card === undefined) {
      return yield* new PapercutError({ message: "This card is already being fixed." });
    }
    yield* publish;
    return card;
  });

  const setFixThread = Effect.fn("PapercutStore.setFixThread")(function* (
    id: string,
    threadId: ThreadId,
    environmentId: EnvironmentId | null,
  ) {
    yield* sql`UPDATE papercut_cards SET fix_thread_id = ${threadId},
      fix_environment_id = ${environmentId} WHERE id = ${id}`;
  }, write);

  const releaseFix = Effect.fn("PapercutStore.releaseFix")(function* (id: string) {
    yield* sql`UPDATE papercut_cards SET status = 'open' WHERE id = ${id}`;
  }, write);

  const markFixedByThread = Effect.fn("PapercutStore.markFixedByThread")(function* (
    threadId: ThreadId,
  ) {
    const at = yield* now;
    const rows = yield* sql`UPDATE papercut_cards SET status = 'fixed', updated_at = ${at}
      WHERE fix_thread_id = ${threadId} AND fix_environment_id IS NULL AND status = 'fixing'
      RETURNING id`;
    if (rows.length > 0) yield* publish;
  }, Effect.mapError(failed));

  const setIssueUrl = Effect.fn("PapercutStore.setIssueUrl")(function* (id: string, url: string) {
    yield* sql`UPDATE papercut_cards SET issue_url = ${url} WHERE id = ${id}`;
  }, write);

  const setClassifier = Effect.fn("PapercutStore.setClassifier")(function* (run: {
    readonly model: string;
    readonly millis: number;
  }) {
    yield* Ref.set(classifier, { watcherError: null, classifier: run });
    yield* publish;
  });

  const setClassifierError = Effect.fn("PapercutStore.setClassifierError")(function* (
    error: string,
  ) {
    yield* Ref.update(classifier, (state) => ({ ...state, watcherError: error }));
    yield* publish;
  });

  return PapercutStore.of({
    list,
    changes: Stream.unwrap(
      // Subscribed before the first read, so no change falls between them.
      PubSub.subscribe(changed).pipe(
        Effect.map((subscription) =>
          Stream.concat(
            Stream.fromEffect(snapshot),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot)),
          ),
        ),
      ),
    ),
    record,
    setIssueUrl,
    update,
    claimFix,
    setFixThread,
    releaseFix,
    markFixedByThread,
    setClassifier,
    setClassifierError,
  });
});

export const layer = Layer.effect(PapercutStore, make);
