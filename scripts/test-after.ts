// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone after-land script with no Effect runtime: shells out to the cached test runner per package and prints a timing table
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// The after-land test suite: every package `vp run -r test` covers, through the cached runner, so
// a landing re-runs only the test files whose traced inputs changed. One cached run per package
// keeps a failure in one package from stopping the rest (`vp run` stops scheduling on the first
// failure) and keeps each run's file list well under Linux's 128 KiB limit for one env variable.
const root = NodePath.resolve(import.meta.dirname, "..");
const { values, positionals } = NodeUtil.parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    concurrency: { type: "string", default: "3" },
    "group-size": { type: "string", default: "8" },
  },
});

const manifests = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "*package.json"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter((file) => file.endsWith("/package.json") && !file.startsWith(".repos/"));
const testFiles = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((file) => /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file));
const packages = manifests
  .filter((file) => {
    const manifest: unknown = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    const test =
      typeof manifest === "object" && manifest !== null && "scripts" in manifest
        ? (manifest.scripts as Record<string, unknown>).test
        : undefined;
    return typeof test === "string" && test.startsWith("vp test run");
  })
  .map((file) => NodePath.dirname(file))
  .filter((dir) => positionals.length === 0 || positionals.includes(dir))
  // The cached runner refuses a directory with no test files; `vp run -r test` passes it.
  .filter((dir) => testFiles.some((file) => file.startsWith(`${dir}/`)))
  .sort();

// A cached task runs under vp's file-access tracing, where a nested `vp run` cannot start its own
// tasks ("Failed to spawn process: Invalid argument"); uncached tasks run untraced.
const UNCACHED = ["scripts/lib/cached-tests.test.ts"];

const results: Array<{
  dir: string;
  exit: number;
  seconds: number;
  failures: Array<[string, Array<string>]>;
}> = [];
for (const dir of packages) {
  console.log(`\n=== ${dir}`);
  const started = performance.now();
  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodePath.join(root, "scripts/test-cached.ts"),
      "--concurrency",
      values.concurrency,
      "--group-size",
      values["group-size"],
      ...UNCACHED.flatMap((file) => ["--uncached", file]),
      dir,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
  );
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.replace(/\u001b\[[0-9;]*m/g, "");
  process.stdout.write(output);
  results.push({
    dir,
    exit: run.status ?? 1,
    seconds: Math.round((performance.now() - started) / 1000),
    failures: failingTests(output),
  });
}

// Door keeps only the last 80 lines of an after entry, so each failing test is repeated last with
// the first lines of its error (an execFileSync error carries the child's stderr there).
function failingTests(output: string) {
  const failures = new Map<string, Array<string>>();
  let current: Array<string> | undefined;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (/^(?:FAIL|×)\s/.test(line)) {
      // A × line sits in the test tree; only a FAIL heading is followed by its error.
      const error = failures.get(line) ?? [];
      failures.set(line, error);
      current = line.startsWith("FAIL") ? error : undefined;
    } else if (current === undefined || /^(?:❯|⎯)/.test(line) || line.startsWith("Test Files")) {
      current = undefined;
    } else if (line !== "" && current.length < 6) {
      current.push(line);
    }
  }
  return [...failures];
}

console.log("\nseconds  exit  package");
for (const { dir, exit, seconds } of results.toSorted((a, b) => b.seconds - a.seconds)) {
  console.log(`${String(seconds).padStart(7)}  ${String(exit).padStart(4)}  ${dir}`);
}
const failed = results.filter((result) => result.exit !== 0);
for (const { dir, failures } of failed) {
  console.log(`\n${dir}: ${failures.length} failing lines`);
  for (const [index, [line, error]] of failures.slice(0, 12).entries()) {
    console.log(`  ${line.slice(0, 200)}`);
    if (index < 3) for (const detail of error) console.log(`      ${detail.slice(0, 200)}`);
  }
}
console.log(
  `${results.length - failed.length}/${results.length} packages passed in ${results.reduce((total, result) => total + result.seconds, 0)} s`,
);
process.exitCode = failed.length === 0 ? 0 : 1;
