// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone after-land script with no Effect runtime: runs the static checks a landing can break and prints the failing ones
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

// door.json's one after-landing entry: static checks, side by side, over the packages changed since
// the last passing run and the packages depending on them. A file no package owns (a root config,
// the lockfile) checks everything, as does a checkout with no passing run yet.
const root = NodePath.resolve(import.meta.dirname, "..");
const passedFile = NodePath.join(root, "node_modules/.cache/after-land-passed");
const git = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

const head = git("rev-parse", "HEAD");
const changedSincePass = () => {
  if (!NodeFS.existsSync(passedFile)) return null;
  const base = NodeFS.readFileSync(passedFile, "utf8").trim();
  const diff = NodeChildProcess.spawnSync("git", ["diff", "--name-only", "--no-renames", base], {
    cwd: root,
    encoding: "utf8",
  });
  return diff.status === 0 ? diff.stdout.split("\n").filter(Boolean) : null;
};
const changed = changedSincePass();

const workspace = readWorkspace();
// The baseline belongs to no package's sources but changes what every package is measured against.
const full = changed === null || changed.includes("scripts/check-baseline.json");
const { affected, outputs } = decide(changed, workspace, full);
const everything = affected.length === workspace.length;
const dirs = workspace.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir);
const present = (changed ?? []).filter((file) => NodeFS.existsSync(NodePath.join(root, file)));
const i18nApps = ["desktop", "mobile", "web"].filter((app) => affected.includes(`@t3tools/${app}`));
const build =
  "vp run build && node apps/web/scripts/verify-eager-chunks.ts && node apps/desktop/scripts/verify-preload-bundle.mjs";

const quote = (files: ReadonlyArray<string>) => files.map((file) => `'${file}'`).join(" ");
const checks = everything
  ? ["vp run check", "vp run knip:check", "vp run i18n:check", build]
  : [
      present.length > 0 && `vp fmt --check --no-error-on-unmatched-pattern ${quote(present)}`,
      dirs.length > 0 && `node scripts/check-ratchet.ts ${quote(dirs)}`,
      affected.includes("@t3tools/marketing") && "vp run --filter @t3tools/marketing typecheck",
      dirs.length > 0 && "vp run knip:check",
      i18nApps.length > 0 &&
        `node scripts/i18n-check.ts ${i18nApps.map((app) => `apps/${app}`).join(" ")}`,
      outputs.build && build,
    ].filter((command) => typeof command === "string");

console.log(
  everything ? "checking everything" : `checking ${dirs.join(", ") || "changed files only"}`,
);
const results = await Promise.all(
  checks.map(
    (command) =>
      new Promise<{ command: string; ok: boolean; seconds: number; output: string }>((resolve) => {
        const started = performance.now();
        const child = NodeChildProcess.spawn(command, { cwd: root, shell: true });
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
  console.log(`${ok ? "pass" : "FAIL"}  ${seconds}s  ${command.slice(0, 160)}`);
}
if (failed.length === 0) {
  NodeFS.mkdirSync(NodePath.dirname(passedFile), { recursive: true });
  NodeFS.writeFileSync(passedFile, head);
}
process.exitCode = failed.length === 0 ? 0 : 1;
