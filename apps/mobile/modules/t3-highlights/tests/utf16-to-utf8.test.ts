import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

// The converter is C++, so its test compiles and runs on the host.
it("transcodes UTF-16 the way jsi::String::utf8 does", () => {
  const run = NodeChildProcess.spawnSync(
    "bash",
    [NodeURL.fileURLToPath(new URL("./run.sh", import.meta.url))],
    { encoding: "utf8" },
  );
  // A signal (an OOM-killed compiler) or a spawn error leaves no exit status, so report all of it.
  expect(
    { status: run.status, signal: run.signal, error: run.error?.message },
    `stdout: ${run.stdout}\nstderr: ${run.stderr}`,
  ).toEqual({ status: 0, signal: null, error: undefined });
});
