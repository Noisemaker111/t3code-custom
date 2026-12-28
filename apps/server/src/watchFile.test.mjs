import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { DirectoryWatchBackend, watchFile } from "./watchDirectoryReplacements.ts";

NodeTest.test("only changes of the watched file are seen, also after it is replaced", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watch-file-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const file = NodePath.join(dir, "settings.json");
  let report;
  const backend = {
    watch: (directory, listener) => {
      report = listener;
      return NodeFS.watch(directory, listener);
    },
  };
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const ready = yield* Deferred.make();
    const seen = yield* Queue.unbounded();
    yield* watchFile(fs, file, () => Deferred.doneUnsafe(ready, Exit.void)).pipe(
      Stream.runForEach(() => Queue.offer(seen, "change")),
      Effect.forkScoped,
    );
    yield* Deferred.await(ready);
    const next = Queue.take(seen).pipe(Effect.timeout("5 seconds"));
    const drain = Queue.clear(seen);

    for (let i = 0; i < 50; i += 1) report("change", "state.sqlite-wal");
    for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
    NodeAssert.equal(yield* Queue.size(seen), 0);

    NodeFS.writeFileSync(file, "1");
    NodeAssert.equal(yield* next, "change");
    NodeFS.writeFileSync(`${file}.tmp`, "2");
    yield* drain;
    NodeFS.renameSync(`${file}.tmp`, file);
    NodeAssert.equal(yield* next, "change");
    yield* drain;
    NodeFS.writeFileSync(file, "3");
    NodeAssert.equal(yield* next, "change");

    const missing = yield* watchFile(fs, NodePath.join(dir, "none", "file")).pipe(
      Stream.runDrain,
      Effect.flip,
    );
    NodeAssert.equal(missing.reason._tag, "NotFound");
  }).pipe(
    Effect.provideService(DirectoryWatchBackend, backend),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
});
