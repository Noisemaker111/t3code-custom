import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";

/** Quick friction, a doc or --help that misled, or a bug worth an issue. */
export const PapercutCategory = Schema.Literals(["papercut", "stale_doc", "issue"]);
export type PapercutCategory = typeof PapercutCategory.Type;

export const PapercutStatus = Schema.Literals(["open", "fixing", "fixed", "dismissed"]);
export type PapercutStatus = typeof PapercutStatus.Type;

/** One root cause of friction agents hit, deduplicated across threads by its fingerprint. */
export const PapercutCard = Schema.Struct({
  /** The fingerprint: a stable slug of the root cause. */
  id: Schema.String,
  category: PapercutCategory.pipe(Schema.withDecodingDefault(Effect.succeed("papercut" as const))),
  /** The stale doc or CLI, or where the problem sits; may be empty. */
  target: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** The GitHub issue filed from this card. */
  issueUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  projectId: ProjectId,
  repoName: Schema.String,
  title: Schema.String,
  whatHappened: Schema.String,
  whyItHappened: Schema.String,
  fixPrompt: Schema.String,
  status: PapercutStatus,
  occurrences: PositiveInt,
  /** Threads that hit it, newest last. */
  sourceThreadIds: Schema.Array(ThreadId),
  fixThreadId: Schema.NullOr(ThreadId),
  /** The linked environment running the fix thread; null when it runs on this server. */
  fixEnvironmentId: Schema.NullOr(EnvironmentId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PapercutCard = typeof PapercutCard.Type;

export const PapercutSnapshot = Schema.Struct({
  cards: Schema.Array(PapercutCard),
  /** Why the last review failed, so a broken background model never reads as a quiet day. */
  watcherError: Schema.NullOr(Schema.String),
  /** The free model that answered the last review, and how fast. */
  classifier: Schema.NullOr(Schema.Struct({ model: Schema.String, millis: Schema.Number })).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type PapercutSnapshot = typeof PapercutSnapshot.Type;

export const PapercutUpdateInput = Schema.Struct({
  id: Schema.String,
  status: Schema.optionalKey(Schema.Literals(["open", "fixed", "dismissed"])),
  fixPrompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
});
export type PapercutUpdateInput = typeof PapercutUpdateInput.Type;

export const PapercutFixInput = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** The prompt as edited on the card, saved before launch. */
      fixPrompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
    }),
  ),
});
export type PapercutFixInput = typeof PapercutFixInput.Type;

export const PapercutFixResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      threadId: Schema.NullOr(ThreadId),
      /** Why nothing was launched for this card. */
      error: Schema.NullOr(Schema.String),
    }),
  ),
});
export type PapercutFixResult = typeof PapercutFixResult.Type;

export const PapercutCreateIssueInput = Schema.Struct({ id: Schema.String });
export const PapercutCreateIssueResult = Schema.Struct({ url: Schema.String });

export class PapercutError extends Schema.TaggedError<PapercutError>()("PapercutError", {
  message: Schema.String,
}) {}
