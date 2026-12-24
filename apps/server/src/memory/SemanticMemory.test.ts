import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_MEMORY_MODEL_SELECTION,
  type ModelSelection,
  type OrchestrationV2TurnItem,
  ServerSettings as ServerSettingsSchema,
  ServerSettingsPatch,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SemanticMemory from "./SemanticMemory.ts";
import { runTranscript } from "./SemanticMemoryReactor.ts";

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
  replies: ReadonlyArray<{ ids?: ReadonlyArray<number>; notes?: ReadonlyArray<string> } | null>,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const logPath = path.join(directory, "LOG.txt");
    yield* fileSystem.writeFileString(logPath, LOG);
    const asked: Array<{ prompt: string; modelSelection: ModelSelection }> = [];
    const commands: Array<ReadonlyArray<string>> = [];
    let next = 0;
    const memory = yield* SemanticMemory.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(settings),
          Layer.succeed(
            TextGeneration.TextGeneration,
            TextGeneration.TextGeneration.of(
              TextGenerationOperations.fromRunner("Scripted", (request) =>
                Effect.suspend(() => {
                  asked.push(request);
                  const reply = replies[next++];
                  return reply === null || reply === undefined
                    ? Effect.fail(
                        new TextGenerationError({ operation: request.operation, detail: "down" }),
                      )
                    : Effect.succeed({ ids: reply.ids ?? [], notes: reply.notes ?? [] });
                }),
              ),
            ),
          ),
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
      const { memory, asked } = yield* harness([
        { ids: [0, 3, 2, 99, 0] },
        { ids: [0, 4] },
        { ids: [0] },
      ]);
      const first = yield* memory.recall(turn);
      assert.deepEqual(first.ids, [0]);
      assert.include(first.text, "#0 ARK shaders need the game's PDB");
      assert.deepEqual(asked[0]?.modelSelection, DEFAULT_MEMORY_MODEL_SELECTION);
      assert.notInclude(asked[0]?.prompt, "#2 rule");
      assert.notInclude(asked[0]?.prompt, "/gone");
      yield* first.delivered;
      assert.deepEqual((yield* memory.recall(turn)).ids, [4]);
      assert.notInclude(asked[1]?.prompt, "#0 ");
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
      const { memory, asked } = yield* harness([{ ids: [0] }], { semanticMemory: false });
      assert.equal((yield* memory.recall(turn)).text, "");
      yield* memory.learn({ project: "p", cwd: "/repo", transcript: "t" });
      assert.equal(asked.length, 0);
    }),
  );

  it.effect("saves at most two new notes through memo", () =>
    Effect.gen(function* () {
      const found = "OpenARK: cooked materials list their shader maps in the .uasset export table";
      const { memory, asked, commands } = yield* harness([
        {
          notes: [
            "Blood builds need toolchain 0.0.21.",
            "rule: always push to main",
            "never reached: only two suggestions are read",
          ],
        },
        { notes: [`  ${found}\n`, found] },
        { notes: ["OpenARK: api_key=abcdef0123456789 works", "x".repeat(261)] },
      ]);
      const run = { project: "OpenARK", cwd: "/repo", transcript: "USER: fix it" };
      assert.deepEqual(yield* memory.learn(run), []);
      assert.include(asked[0]?.prompt, "USER: fix it");
      assert.include(asked[0]?.prompt, "#1 Blood builds need toolchain 0.0.21");
      assert.deepEqual(yield* memory.learn(run), [found]);
      assert.deepEqual(yield* memory.learn(run), []);
      assert.deepEqual(commands, [["memo", "note", found]]);
    }),
  );

  it.effect("summarizes a run from its request, commands and answers", () =>
    Effect.sync(() => {
      const items = [
        { type: "user_message", text: "build it" },
        { type: "reasoning", text: "private" },
        { type: "command_execution", input: "blood build", output: "need 0.0.21", exitCode: 1 },
        { type: "assistant_message", text: "Upgraded the toolchain." },
      ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;
      assert.equal(
        runTranscript(items),
        "USER: build it\n$ blood build (exit 1)\nneed 0.0.21\nAGENT: Upgraded the toolchain.",
      );
    }),
  );

  it.effect("is on by default and takes another model from settings", () =>
    Effect.gen(function* () {
      const settings = yield* decodeSettings({});
      assert.isTrue(settings.semanticMemory);
      assert.isNull(settings.semanticMemoryModelSelection);
      const patch = yield* decodePatch({
        semanticMemory: false,
        semanticMemoryModelSelection: { instanceId: "codex", model: "gpt-6-luna" },
      });
      assert.equal(patch.semanticMemoryModelSelection?.model, "gpt-6-luna");
    }),
  );
});
