#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; plain Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
// Checks the apps named as arguments (all three by default), side by side.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const ALL_APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const apps = process.argv.length > 2 ? process.argv.slice(2) : ALL_APPS;
const root = NodePath.resolve(import.meta.dirname, "..");

const check = (app: string) =>
  new Promise<boolean>((resolve) => {
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    const gt = NodeChildProcess.spawn(
      process.execPath,
      // The cache (gt-lock.json, written by i18n:generate) rescans only changed files: 45 s to 7 s.
      ["node_modules/gt/bin/main.js", "generate", "--check", "--experimental-extraction-cache"],
      { cwd: NodePath.join(root, app) },
    );
    let output = "";
    gt.stdout.on("data", (chunk) => (output += chunk));
    gt.stderr.on("data", (chunk) => (output += chunk));
    gt.on("close", (status) => {
      if (status !== 0) console.error(`${app}: catalogs are out of date\n${output}`);
      resolve(status === 0);
    });
  });

const results = await Promise.all(apps.map(check));
if (results.includes(false)) {
  console.error(
    "\nRun `vp run i18n:generate` in the app. Keys missing from a locale render English.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${apps.join(", ")}.`);
}
