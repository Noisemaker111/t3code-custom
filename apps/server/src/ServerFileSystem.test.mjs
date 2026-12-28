import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerFileSystem from "./ServerFileSystem.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";

const folder = (t) => {
  const made = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-fs-"));
  t.after(() => NodeFS.rmSync(made, { recursive: true, force: true }));
  return made;
};

NodeTest.test(
  "a missing file is answered without building an error, and other failures still fail",
  async (t) => {
    const root = folder(t);
    NodeFS.writeFileSync(NodePath.join(root, "file"), "");
    let accesses = 0;
    const counted = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fileSystem) => ({
        ...fileSystem,
        exists: (path) => {
          accesses += 1;
          return fileSystem.exists(path);
        },
      })),
    ).pipe(Layer.provide(NodeServices.layer));
    const run = (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.exists(path)).pipe(
        Effect.result,
        Effect.provide(ServerFileSystem.layer.pipe(Layer.provide(counted))),
        Effect.runPromise,
      );
    NodeAssert.equal((await run(NodePath.join(root, "file"))).success, true);
    NodeAssert.equal((await run(NodePath.join(root, "none"))).success, false);
    NodeAssert.equal(accesses, 0);
    NodeAssert.equal(
      (await run(NodePath.join(root, "file", "below"))).failure.reason._tag,
      "BadResource",
    );
    NodeAssert.equal((await run(`${root}\0`))._tag, "Failure");
  },
);

NodeTest.test("checkouts beside each other share one look at the folders above them", async (t) => {
  const root = folder(t);
  const checkouts = Array.from({ length: 100 }, (_, i) => NodePath.join(root, "worktrees", `${i}`));
  const asked = [];
  const counted = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fileSystem) => ({
      ...fileSystem,
      exists: (path) => {
        asked.push(path);
        return fileSystem.exists(path);
      },
    })),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  await Effect.gen(function* () {
    const config = yield* VcsProjectConfig.VcsProjectConfig;
    for (let round = 0; round < 5; round += 1) {
      for (const cwd of checkouts) NodeAssert.equal(yield* config.resolveKind({ cwd }), "auto");
    }
    NodeAssert.equal(asked.length, new Set(asked).size);

    const configured = NodePath.join(root, "other");
    NodeFS.mkdirSync(NodePath.join(configured, ".t3code"), { recursive: true });
    const file = NodePath.join(configured, ".t3code", "vcs.json");
    NodeFS.writeFileSync(file, JSON.stringify({ vcs: { kind: "git" } }));
    const cwd = NodePath.join(configured, "inside");
    NodeAssert.equal(yield* config.resolveKind({ cwd }), "git");
    NodeFS.rmSync(file);
    NodeAssert.equal(yield* config.resolveKind({ cwd }), "auto");
  }).pipe(
    Effect.provide(VcsProjectConfig.layer.pipe(Layer.provideMerge(counted))),
    Effect.runPromise,
  );
});
