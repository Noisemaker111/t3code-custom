import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ServerSettings as ServerSettingsSchema,
  ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as BackgroundModel from "../backgroundModel/BackgroundModel.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SemanticMemory from "./SemanticMemory.ts";

const LOG = `#0 2026-12-01 ARK shaders need the game's PDB to name constant buffers
#1 2026-12-02 Blood builds need toolchain 0.0.21
#2 2026-12-03 rule: never close Jon's games
#3 2026-12-04 old path for the ARK assets is /gone
#4 2026-12-05 retires #3: ARK assets are read from the Steam library
`;

const decodeSettings = Schema.decodeEffect(ServerSettingsSchema);
const decodePatch = Schema.decodeEffect(ServerSettingsPatch);

/** A memory folder, a scripted model and a `memo` that appends like the real one. */
const harness = (
  replies: ReadonlyArray<ReadonlyArray<number> | null>,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const logPath = path.join(directory, "LOG.txt");
    yield* fileSystem.writeFileString(logPath, LOG);
    const asked: Array<string> = [];
    const commands: Array<ReadonlyArray<string>> = [];
    let next = 0;
    const memory = yield* SemanticMemory.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(settings),
          Layer.succeed(BackgroundModel.BackgroundModel, {
            ask: () => Effect.die("unused"),
            review: () => Effect.die("unused"),
            recall: (input) =>
              Effect.suspend(() => {
                asked.push(input.entries.map((e) => `#${e.id} ${e.text}`).join("\n"));
                const ids = replies[next++];
                return ids === null || ids === undefined
                  ? Effect.fail(new BackgroundModel.BackgroundModelError({ message: "down" }))
                  : Effect.succeed({
                      value: { ids, history: [], tools: [] },
                      model: "free",
                      millis: 1,
                    });
              }),
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.gen(function* () {
                commands.push([input.command, ...input.args]);
                const log = yield* fileSystem.readFileString(logPath);
                yield* fileSystem.writeFileString(
                  logPath,
                  `${log}#${100 + commands.length} 2026-12-06 ${input.args[1]}\n`,
                );
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }).pipe(Effect.orDie),
          }),
        ),
      ),
      Effect.provideService(HostProcess.Environment, { MEMORY_DIR: directory }),
    );
    return { memory, asked, commands };
  });

const turn = {
  threadId: ThreadId.make("thread-1"),
  project: "OpenARK",
  task: "the sea creature looks washed out",
  cwd: "/repo",
  compactions: 0,
};

it.layer(NodeServices.layer)("SemanticMemory", (it) => {
  it.effect("parses active entries, hiding retired ones", () =>
    Effect.sync(() => {
      const log = SemanticMemory.parseMemoryLog(LOG);
      assert.deepEqual(
        log.active.map((entry) => entry.id),
        [0, 1, 2, 4],
      );
      assert.equal(log.active.at(-1)?.text, "ARK assets are read from the Steam library");
      assert.equal(log.all.length, 5);
    }),
  );

  it.effect("recalls the model's picks once per thread, never rules or retired entries", () =>
    Effect.gen(function* () {
      const { memory, asked } = yield* harness([[0, 3, 2, 99, 0], [0, 4], [0]]);
      const first = yield* memory.recall(turn);
      assert.deepEqual(first.ids, [0]);
      assert.include(first.text, "#0 ARK shaders need the game's PDB");
      assert.notInclude(asked[0], "#2 rule");
      assert.notInclude(asked[0], "/gone");
      yield* first.delivered;
      assert.deepEqual((yield* memory.recall(turn)).ids, [4]);
      assert.notInclude(asked[1], "#0 ");
      const other = yield* memory.recall({ ...turn, threadId: ThreadId.make("thread-2") });
      assert.deepEqual(other.ids, [0]);
    }),
  );

  it.effect("starts the turn without recall when the model is unavailable", () =>
    Effect.gen(function* () {
      const { memory } = yield* harness([null]);
      assert.equal((yield* memory.recall(turn)).text, "");
    }),
  );

  it.effect("does nothing when turned off", () =>
    Effect.gen(function* () {
      const { memory, asked, commands } = yield* harness([[0]], { semanticMemory: false });
      assert.equal((yield* memory.recall(turn)).text, "");
      yield* memory.remember([{ note: "OpenARK: something new", statedByUser: false }]);
      assert.equal(asked.length, 0);
      assert.equal(commands.length, 0);
    }),
  );

  it.effect("saves only new notes, and a rule only when the user stated it", () =>
    Effect.gen(function* () {
      const found = "OpenARK: cooked materials list their shader maps in the .uasset export table";
      const { memory, commands } = yield* harness([]);
      const note = (text: string, statedByUser = false) => ({ note: text, statedByUser });
      assert.deepEqual(
        yield* memory.remember([
          note("Blood builds need toolchain 0.0.21."),
          note("rule: always push to main"),
          note("retires #1: gone"),
          note("OpenARK: api_key=abcdef0123456789 works"),
          note("x".repeat(261)),
          note(`  ${found}\n`),
          note(found),
          note("rule: land with door", true),
        ]),
        [found, "rule: land with door"],
      );
      assert.equal(commands.length, 2);
    }),
  );

  it.effect("is on by default", () =>
    Effect.gen(function* () {
      const settings = yield* decodeSettings({});
      assert.isTrue(settings.semanticMemory);
      assert.isTrue(settings.threadReview);
      assert.isFalse(settings.papercutAutoIssues);
      assert.equal(settings.backgroundModelEndpoint, "http://127.0.0.1:8088/v1");
      const patch = yield* decodePatch({ semanticMemory: false, backgroundModel: "tiny" });
      assert.equal(patch.backgroundModel, "tiny");
    }),
  );
});
