/**
 * What a turn should know before it starts, picked by tiny local models: notes from the fleet memory
 * (`memo`, ~/.optmem/memory), earlier thread messages the task points back to, and tools the
 * projects already have. Thread review saves what finished work found out.
 */
import type { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as BackgroundModel from "../backgroundModel/BackgroundModel.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";

/** A turn starts without recall rather than wait longer. */
const RECALL_WAIT = "4 seconds";
const RECALL_MODEL_WAIT = "3 seconds";
const MAX_RECALLED = 5;
const MAX_NOTE_BYTES = 260;
const MAX_TASK_CHARS = 800;

interface MemoryEntry {
  readonly id: number;
  readonly text: string;
}

interface MemoryLog {
  /** Entries nothing has retired, standing rules included. */
  readonly active: ReadonlyArray<MemoryEntry>;
  /** Every entry's text, retired ones included, so none is saved again. */
  readonly all: ReadonlyArray<MemoryEntry>;
}

class MemoError extends Schema.TaggedError<MemoError>()("MemoError", {
  command: Schema.String,
  code: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
}) {}

const ENTRY = /^#(\d+) \d{4}-\d\d-\d\d (.*)$/;
const RETIRES = /^retires((?:\s+#\d+)+):\s*(.*)$/;
const RULE = /^rule(\([^)]*\))?:/i;

export const parseMemoryLog = (log: string): MemoryLog => {
  const all: Array<MemoryEntry> = [];
  const retired = new Set<number>();
  for (const line of log.split("\n")) {
    const entry = ENTRY.exec(line.trimEnd());
    if (entry === null) continue;
    let text = entry[2]!;
    const retires = RETIRES.exec(text);
    if (retires !== null) {
      for (const id of retires[1]!.match(/\d+/g)!) retired.add(Number(id));
      text = retires[2]!;
    }
    all.push({ id: Number(entry[1]), text });
  }
  return { all, active: all.filter((entry) => !retired.has(entry.id)) };
};

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

const SECRET =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.|-----BEGIN [A-Z ]*PRIVATE KEY|(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S{8,})/i;

/** Why a suggested note must not be saved, or undefined when it may be. */
const rejectedNote = (note: string, statedByUser: boolean, log: MemoryLog): string | undefined => {
  if (note === "") return "empty";
  if (Buffer.byteLength(note) > MAX_NOTE_BYTES) return `over ${MAX_NOTE_BYTES} bytes`;
  // Rulings are the user's to make, and retiring hides entries: neither is a model's call.
  if (/^retires\b/i.test(note)) return "retires an entry";
  if (RULE.test(note) && !statedByUser) return "writes a rule the user did not state";
  if (SECRET.test(note)) return "looks like a secret";
  const key = normalize(note);
  if (log.all.some((entry) => normalize(entry.text) === key)) return "already saved";
  return undefined;
};

const listEntries = (entries: ReadonlyArray<MemoryEntry>) =>
  entries.map((entry) => `#${entry.id} ${entry.text}`).join("\n");

interface Recall {
  /** Context for the turn's prompt, empty when nothing is relevant. */
  readonly text: string;
  readonly ids: ReadonlyArray<number>;
  /** Call once the turn took the text, so the thread is not told again. */
  readonly delivered: Effect.Effect<void>;
}

const formatRecall = (
  notes: ReadonlyArray<MemoryEntry>,
  { history, tools }: BackgroundModel.BackgroundRecall,
) => {
  const sections: Array<string> = [];
  if (notes.length > 0) {
    sections.push(
      `Saved notes from earlier sessions that may matter here (search more with \`memo recall <regex>\`):\n${listEntries(notes)}`,
    );
  }
  if (history.length > 0) {
    const lines = history.map(
      (found) =>
        `- ${found.date} "${found.title}" (thread ${found.threadId}), ${found.role === "user" ? "user" : "agent"}: ${found.text}`,
    );
    sections.push(
      `Said earlier, in this thread before it left your context or in another one (read more with \`t3_thread_read\`):\n${lines.join("\n")}`,
    );
  }
  if (tools.length > 0) {
    const lines = tools.map(
      (found) => `- ${found.name === "" ? "" : `${found.name}: `}${found.text} (${found.path})`,
    );
    sections.push(
      `The projects already have this, so check it before building it again:\n${lines.join("\n")}`,
    );
  }
  return sections.length === 0 ? "" : `<memory-recall>\n${sections.join("\n\n")}\n</memory-recall>`;
};

const NO_RECALL: Recall = { text: "", ids: [], delivered: Effect.void };

/** Said in the prompt, so a turn without recall is never mistaken for one with nothing to recall. */
const RECALL_DOWN: Recall = {
  ...NO_RECALL,
  text: "<memory-recall>\nMemory recall failed for this turn: the local background model did not answer (T3 restarts a stopped one). Nothing was checked, so search saved notes with `memo recall <regex>`.\n</memory-recall>",
};

interface SemanticMemoryShape {
  /** Never fails or waits long: an unavailable model is logged and said in the text. */
  readonly recall: (input: {
    readonly threadId: ThreadId;
    readonly project: string;
    readonly task: string;
    readonly cwd: string;
    /** Compactions the thread has had: what it was told before one is gone from its context. */
    readonly compactions: number;
  }) => Effect.Effect<Recall>;
  /** Saves the new notes through `memo`; returns those saved. Never fails. */
  readonly remember: (
    notes: ReadonlyArray<{ readonly note: string; readonly statedByUser: boolean }>,
  ) => Effect.Effect<ReadonlyArray<string>>;
}

/** Off unless the server provides `layer`, so no test harness reads or writes the real memory. */
export class SemanticMemory extends Context.Reference<SemanticMemoryShape>(
  "t3/memory/SemanticMemory",
  {
    defaultValue: (): SemanticMemoryShape => ({
      recall: () => Effect.succeed(NO_RECALL),
      remember: () => Effect.succeed([]),
    }),
  },
) {}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const model = yield* BackgroundModel.BackgroundModel;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ProcessRunner.ProcessRunner;
  const environment = yield* HostProcess.Environment;
  const directory =
    environment.MEMORY_DIR ?? path.join(yield* HostProcess.HomeDirectory, ".optmem", "memory");
  // What each thread was told since its last compaction.
  const delivered = new Map<ThreadId, { compactions: number; keys: Set<string> }>();
  // Two runs that found the same thing must not both pass the duplicate check.
  const writing = yield* Semaphore.make(1);

  const readLog = fileSystem
    .readFileString(path.join(directory, "LOG.txt"))
    .pipe(Effect.map(parseMemoryLog));

  const enabled = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.semanticMemory),
  );

  const recall: SemanticMemoryShape["recall"] = Effect.fn("SemanticMemory.recall")(
    function* (input) {
      if (!(yield* enabled)) return NO_RECALL;
      const earlier = delivered.get(input.threadId);
      const told = earlier?.compactions === input.compactions ? earlier.keys : new Set<string>();
      const entries = (yield* readLog).active.filter(
        // Standing rules already reach every session.
        (entry) => !RULE.test(entry.text) && !told.has(`note:${entry.id}`),
      );
      const reply = yield* model
        .recall({
          threadId: input.threadId,
          project: input.project,
          task: input.task.slice(0, MAX_TASK_CHARS),
          entries,
          maxResults: MAX_RECALLED,
          timeout: RECALL_MODEL_WAIT,
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logError("memory recall failed; the turn starts without it", {
              threadId: input.threadId,
              error: error.message,
            }),
          ),
          Effect.option,
        );
      if (Option.isNone(reply)) return RECALL_DOWN;
      const picked = [...new Set(reply.value.value.ids)]
        .flatMap((id) => entries.find((entry) => entry.id === id) ?? [])
        .slice(0, MAX_RECALLED);
      const { value } = reply.value;
      const history = value.history.filter((found) => !told.has(found.key));
      const tools = value.tools.filter((found) => !told.has(found.key));
      const text = formatRecall(picked, { ids: value.ids, history, tools });
      if (text === "") return NO_RECALL;
      const ids = picked.map((entry) => entry.id);
      const keys = [
        ...ids.map((id) => `note:${id}`),
        ...history.map((found) => found.key),
        ...tools.map((found) => found.key),
      ];
      return {
        ids,
        text,
        delivered: Effect.sync(() => {
          delivered.set(input.threadId, {
            compactions: input.compactions,
            keys: new Set([...told, ...keys]),
          });
        }),
      } satisfies Recall;
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeout(RECALL_WAIT),
        Effect.timed,
        Effect.tap(([duration, result]) =>
          Effect.logInfo("memory recall", {
            threadId: input.threadId,
            ids: result.ids,
            millis: Math.round(Duration.toMillis(duration)),
          }),
        ),
        Effect.map(([, result]) => result),
        Effect.catchCause((cause) =>
          Effect.logWarning("memory recall unavailable; the turn starts without it", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(NO_RECALL)),
        ),
      ),
  );

  const memo = Effect.fn("SemanticMemory.memo")(function* (args: ReadonlyArray<string>) {
    const output = yield* processes.run({
      command: "memo",
      args,
      env: { ...environment, MEMORY_DIR: directory },
      timeout: "30 seconds",
    });
    if (output.code !== 0) {
      return yield* new MemoError({
        command: args[0]!,
        code: output.code,
        stderr: output.stderr.trim(),
      });
    }
  });

  const syncs = fileSystem.readFileString(path.join(directory, "config")).pipe(
    Effect.map((config) => /^\s*PEER\s*=\s*\S/m.test(config)),
    Effect.orElseSucceed(() => false),
  );

  const save = Effect.fnUntraced(function* (notes: Parameters<SemanticMemoryShape["remember"]>[0]) {
    const saved: Array<string> = [];
    for (const suggestion of notes) {
      const note = suggestion.note.replace(/\s+/g, " ").trim();
      const rejected = rejectedNote(note, suggestion.statedByUser, yield* readLog);
      if (rejected !== undefined) {
        yield* Effect.logInfo("memory note not saved", { reason: rejected });
        continue;
      }
      yield* memo(["note", note]);
      saved.push(note);
    }
    if (saved.length > 0 && (yield* syncs)) yield* memo(["sync"]);
    return saved;
  });

  const remember: SemanticMemoryShape["remember"] = Effect.fn("SemanticMemory.remember")(
    function* (notes) {
      if (notes.length === 0 || !(yield* enabled)) return [];
      return yield* writing.withPermit(save(notes));
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("saving what a thread found to memory failed", { cause }).pipe(
        Effect.as([]),
      ),
    ),
  );

  return { recall, remember } satisfies SemanticMemoryShape;
});

export const layer = Layer.effect(SemanticMemory, make).pipe(
  Layer.provide(Layer.merge(ProcessRunner.layer, BackgroundModel.layer)),
);
