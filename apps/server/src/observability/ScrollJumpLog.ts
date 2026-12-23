import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export const SCROLL_JUMPS_LOG_FILENAME = "scroll-jumps.ndjson";
export const SCROLL_JUMPS_ROTATED_FILENAME = "scroll-jumps.1.ndjson";
export const SCROLL_JUMPS_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SCROLL_JUMPS_MAX_EVENTS_PER_BATCH = 50;

const ScrollJumpSnapshotSchema = Schema.Struct({
  scrollTop: Schema.Number,
  scrollHeight: Schema.Number,
  clientHeight: Schema.Number,
  distanceFromBottom: Schema.Number,
});

const ScrollJumpCauseSchema = Schema.Struct({
  tsMs: Schema.Number,
  agoMs: Schema.optional(Schema.Number),
  kind: Schema.Literals([
    "legend-scroll-adjust",
    "item-size",
    "data-change",
    "layout-resize",
    "composer-focus",
    "programmatic-scroll",
  ]),
  detail: Schema.String,
  deltaPx: Schema.optional(Schema.Number),
  itemKey: Schema.optional(Schema.String),
  index: Schema.optional(Schema.Number),
  oldSize: Schema.optional(Schema.Number),
  newSize: Schema.optional(Schema.Number),
  aboveOrBelowViewport: Schema.optional(Schema.Literals(["above", "in-view", "below", "unknown"])),
  caller: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  anchorId: Schema.optional(Schema.String),
});

export const ScrollJumpEventSchema = Schema.Struct({
  timestamp: Schema.String,
  threadId: Schema.String,
  platform: Schema.Literals(["desktop", "mobile-web", "pwa-standalone"]),
  viewport: Schema.Struct({
    innerWidth: Schema.Number,
    innerHeight: Schema.Number,
    visualViewportHeight: Schema.NullOr(Schema.Number),
    visualViewportScale: Schema.NullOr(Schema.Number),
    visualViewportOffsetTop: Schema.NullOr(Schema.Number),
  }),
  before: ScrollJumpSnapshotSchema,
  after: ScrollJumpSnapshotSchema,
  scrollDeltaPx: Schema.Number,
  anchor: Schema.Struct({
    id: Schema.NullOr(Schema.String),
    index: Schema.NullOr(Schema.Number),
    beforeTop: Schema.NullOr(Schema.Number),
    afterTop: Schema.NullOr(Schema.Number),
    anchorDeltaPx: Schema.NullOr(Schema.Number),
    uncompensatedDocShiftPx: Schema.NullOr(Schema.Number),
  }),
  state: Schema.Struct({
    followMode: Schema.Boolean,
    isGenerating: Schema.Boolean,
    activeRunId: Schema.NullOr(Schema.String),
    lastUserInput: Schema.Struct({
      kind: Schema.Literals(["wheel", "touch", "key", "pointer", "none"]),
      msAgo: Schema.NullOr(Schema.Number),
      deltaPx: Schema.Number,
    }),
  }),
  recentCauses: Schema.Array(ScrollJumpCauseSchema),
  why: Schema.String,
});

export const ScrollJumpBatchSchema = Schema.Struct({
  events: Schema.Array(ScrollJumpEventSchema),
});

export type ScrollJumpEventRecord = typeof ScrollJumpEventSchema.Type;
export type ScrollJumpBatchPayload = typeof ScrollJumpBatchSchema.Type;

export const decodeScrollJumpBatch = Schema.decodeUnknownEffect(ScrollJumpBatchSchema);

export class ScrollJumpLog extends Context.Service<
  ScrollJumpLog,
  {
    readonly filePath: string;
    readonly record: (events: ReadonlyArray<ScrollJumpEventRecord>) => Effect.Effect<void>;
  }
>()("t3/observability/ScrollJumpLog") {}

export const make = Effect.fn("ScrollJumpLog.make")(function* (options: {
  readonly logsDir: string;
  readonly maxBytes?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(options.logsDir, SCROLL_JUMPS_LOG_FILENAME);
  const rotatedPath = path.join(options.logsDir, SCROLL_JUMPS_ROTATED_FILENAME);
  const maxBytes = options.maxBytes ?? SCROLL_JUMPS_MAX_FILE_BYTES;
  const lock = Semaphore.makeUnsafe(1);

  const record = Effect.fn("ScrollJumpLog.record")(function* (
    events: ReadonlyArray<ScrollJumpEventRecord>,
  ) {
    if (events.length === 0) return;
    const bounded = events.slice(0, SCROLL_JUMPS_MAX_EVENTS_PER_BATCH);
    const receivedAt = DateTime.formatIso(yield* DateTime.now);
    const lines =
      bounded
        .map((event) =>
          JSON.stringify({
            receivedAt,
            ...event,
            recentCauses: event.recentCauses.slice(-16),
          }),
        )
        .join("\n") + "\n";

    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(options.logsDir, { recursive: true });
        const currentSize = yield* fs.stat(filePath).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        const incomingBytes = Buffer.byteLength(lines, "utf8");
        if (currentSize > 0 && currentSize + incomingBytes > maxBytes) {
          yield* fs.remove(rotatedPath, { force: true }).pipe(Effect.ignore);
          yield* fs.rename(filePath, rotatedPath).pipe(Effect.ignore);
        }
        yield* fs.writeFileString(filePath, lines, { flag: "a" });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to write scroll jump flight recorder log", {
            filePath,
            cause,
          }),
        ),
      ),
    );
  });

  return ScrollJumpLog.of({
    filePath,
    record,
  });
});

export const layer = Layer.effect(
  ScrollJumpLog,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* make({ logsDir: config.logsDir });
  }),
);
