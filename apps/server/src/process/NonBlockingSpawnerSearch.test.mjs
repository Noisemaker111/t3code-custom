import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

const spawner = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

NodeTest.test(
  "a program is searched for once, and a change to it is seen at once",
  { skip: HostProcess.Platform.defaultValue() !== "linux" },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-spawner-"));
    test.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const folders = Array.from({ length: 20 }, (_, index) => NodePath.join(dir, `${index}`));
    for (const folder of folders) NodeFS.mkdirSync(folder);
    const tool = NodePath.join(folders.at(-1), "tool");
    const write = (mode) => {
      NodeFS.writeFileSync(tool, "#!/bin/sh\necho ran\n");
      NodeFS.chmodSync(tool, mode);
    };
    write(0o755);
    const access = test.mock.method(NodeFSP.default, "access");
    NodeModule.syncBuiltinESMExports();
    test.after(() => {
      access.mock.restore();
      NodeModule.syncBuiltinESMExports();
    });
    const run = ChildProcessSpawner.ChildProcessSpawner.use((service) =>
      service.string(
        ChildProcess.make("tool", [], { env: { PATH: `${folders.join(":")}:/usr/bin:/bin` } }),
      ),
    ).pipe(
      Effect.match({ onSuccess: (out) => out.trim(), onFailure: (error) => error.reason._tag }),
    );
    await Effect.gen(function* () {
      NodeAssert.equal(yield* run, "ran");
      const searched = access.mock.callCount();
      NodeAssert.equal(yield* run, "ran");
      NodeAssert.ok(searched >= 20, `${searched} looks at first`);
      NodeAssert.ok(access.mock.callCount() - searched < 3, "the second start searched again");
      NodeFS.chmodSync(tool, 0o644);
      NodeAssert.equal(yield* run, "PermissionDenied");
      NodeFS.rmSync(tool);
      NodeAssert.equal(yield* run, "NotFound");
      write(0o755);
      NodeAssert.equal(yield* run, "ran");
    }).pipe(Effect.provide(spawner), Effect.runPromise);
  },
);
