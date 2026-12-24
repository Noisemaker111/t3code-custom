// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone after-land script with no Effect runtime: runs the whole-repo checks and prints the failing ones
import * as NodeChildProcess from "node:child_process";

// door.json's one after-landing entry: the static whole-repo checks, side by side. No tests: the
// door runs the ones beside a change before it lands. `vp run test` runs every Node test on demand.
const checks = [
  "vp run check",
  "vp run knip:check",
  "vp run i18n:check",
  "vp run build && node apps/web/scripts/verify-eager-chunks.ts && node apps/desktop/scripts/verify-preload-bundle.mjs",
];

const results = await Promise.all(
  checks.map(
    (command) =>
      new Promise<{ command: string; ok: boolean; seconds: number; output: string }>((resolve) => {
        const started = performance.now();
        const child = NodeChildProcess.spawn(command, { shell: true });
        let output = "";
        const collect = (chunk: Buffer) => {
          output = (output + chunk.toString()).slice(-200_000);
        };
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        child.on("close", (code) => {
          const seconds = Math.round((performance.now() - started) / 1000);
          resolve({ command, ok: code === 0, seconds, output });
        });
      }),
  ),
);

// Door keeps only the last 80 lines of a failing entry, so the failures share them.
const failed = results.filter((result) => !result.ok);
for (const { command, output } of failed) {
  console.log(`\n=== failed: ${command}`);
  console.log(
    output
      .trimEnd()
      .split("\n")
      .slice(-Math.floor(60 / failed.length))
      .join("\n"),
  );
}
console.log("");
for (const { command, ok, seconds } of results) {
  console.log(`${ok ? "pass" : "FAIL"}  ${seconds}s  ${command}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;
