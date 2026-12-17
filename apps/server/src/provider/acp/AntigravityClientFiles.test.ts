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

it.layer(NodeServices.layer)("readAntigravityClientTextFile", (it) => {
  it.effect("returns a small whole-file read untouched", () =>
    Effect.gen(function* () {
      const contents = "hello\nworld\n";
      const { cwd, filePath } = yield* writeFile({ contents, name: "small.txt" });
      const response = yield* readFile({ cwd, filePath });
      expect(response.content).toBe(contents);
    }),
  );

  it.effect("returns a >16 KB whole-file read intact without slicing out the middle", () =>
    Effect.gen(function* () {
      const contents = `${"h".repeat(7_000)}\n${"m".repeat(20_000)}\n${"t".repeat(7_000)}\n`;
      const { cwd, filePath } = yield* writeFile({ contents, name: "big.txt" });
      const response = yield* readFile({ cwd, filePath });
      expect(response.content).toBe(contents);
    }),
  );

  it.effect("handles explicit line/limit sliced reads", () =>
    Effect.gen(function* () {
      const contents = Array.from({ length: 4_000 }, (_, index) => `line-${index}`).join("\n");
      const { cwd, filePath } = yield* writeFile({ contents, name: "sliced.txt" });
      const sliced = yield* readFile({ cwd, filePath, line: 10, limit: 5 });
      expect(sliced.content).toBe("line-9\nline-10\nline-11\nline-12\nline-13");
      const limited = yield* readFile({ cwd, filePath, limit: 3 });
      expect(limited.content).toBe("line-0\nline-1\nline-2");
    }),
  );
});
