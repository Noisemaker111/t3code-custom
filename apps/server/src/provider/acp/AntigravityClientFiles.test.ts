import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

const writeFile = Effect.fn("AntigravityClientFiles.test.writeFile")(function* (input: {
  readonly contents: string;
  readonly name: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-client-files-" });
  const filePath = path.join(cwd, input.name);
  yield* fs.writeFileString(filePath, input.contents);
  return { cwd, filePath };
});

const readFile = (input: {
  readonly cwd: string;
  readonly filePath: string;
  readonly line?: number;
  readonly limit?: number;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* readAntigravityClientTextFile({
      fileSystem: fs,
      path,
      cwd: input.cwd,
      allowedRoots: [input.cwd],
      request: {
        sessionId: "test-session",
        path: input.filePath,
        ...(input.line === undefined ? {} : { line: input.line }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
    });
  });

const withMaskOff = <A, E, R>(value: string | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.TOOL_OUTPUT_MASK_OFF;
      if (value === undefined) {
        delete process.env.TOOL_OUTPUT_MASK_OFF;
      } else {
        process.env.TOOL_OUTPUT_MASK_OFF = value;
      }
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) {
          delete process.env.TOOL_OUTPUT_MASK_OFF;
        } else {
          process.env.TOOL_OUTPUT_MASK_OFF = previous;
        }
      }),
  );

it.layer(NodeServices.layer)("readAntigravityClientTextFile", (it) => {
  it.effect("returns a small whole-file read untouched", () =>
    Effect.gen(function* () {
      const contents = "hello\nworld\n";
      const { cwd, filePath } = yield* writeFile({ contents, name: "small.txt" });
      const response = yield* readFile({ cwd, filePath });
      expect(response.content).toBe(contents);
    }),
  );

  it.effect("masks a >16 KB blind whole-file read with head, tail and the file path", () =>
    withMaskOff(
      undefined,
      Effect.gen(function* () {
        const head = `${"h".repeat(7_000)}\n`;
        const tail = `${"t".repeat(7_000)}\n`;
        const contents = `${head}${"m".repeat(20_000)}\n${tail}`;
        const { cwd, filePath } = yield* writeFile({ contents, name: "big.txt" });
        const response = yield* readFile({ cwd, filePath });
        expect(response.content).not.toBe(contents);
        expect(response.content.startsWith("h".repeat(100))).toBe(true);
        expect(response.content).toContain("...[omitted");
        expect(response.content).toContain(`full output saved to ${filePath}`);
        expect(response.content).toContain("t".repeat(100));
        expect(response.content).toContain("`line`/`limit`");
        expect(response.content).toContain(filePath);
      }),
    ),
  );

  it.effect("never masks an explicit line/limit sliced read", () =>
    withMaskOff(
      undefined,
      Effect.gen(function* () {
        const contents = Array.from({ length: 4_000 }, (_, index) => `line-${index}`).join("\n");
        const { cwd, filePath } = yield* writeFile({ contents, name: "sliced.txt" });
        const sliced = yield* readFile({ cwd, filePath, line: 10, limit: 5 });
        expect(sliced.content).toBe("line-9\nline-10\nline-11\nline-12\nline-13");
        const limited = yield* readFile({ cwd, filePath, limit: 3 });
        expect(limited.content).toBe("line-0\nline-1\nline-2");
      }),
    ),
  );

  it.effect("TOOL_OUTPUT_MASK_OFF=1 bypasses masking of a blind whole-file read", () =>
    withMaskOff(
      "1",
      Effect.gen(function* () {
        const contents = `${"x".repeat(40_000)}\n`;
        const { cwd, filePath } = yield* writeFile({ contents, name: "off.txt" });
        const response = yield* readFile({ cwd, filePath });
        expect(response.content).toBe(contents);
      }),
    ),
  );
});
