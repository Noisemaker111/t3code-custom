#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- runs as plain `node` with no packages installed.
// The Checks page in a terminal: every check run of every project, the same parts, the same ids and
// the same text the page's Copy button gives. In a chat's own box, use T3's `t3_checks` tool.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { askChecks, CheckAskError, CHECKS_HELP } from "../apps/server/src/checks/askChecks.ts";
import { CheckStore, collect, importLandings } from "../apps/server/src/checks/CheckStore.ts";
import { gitHubAppToken, hasGitHubApp } from "../apps/server/src/github/GitHubAppToken.ts";
import { GitHubWatcher } from "../apps/server/src/github/GitHubWatcher.ts";

const HELP = `checks: every check run of every project, and where its time went

${CHECKS_HELP}

collect [how many]       bring in new runs from GitHub now
import <times.jsonl>     add landings of the old gate`;

const words = process.argv.slice(2);
const home = NodeOS.homedir();
/** `{"ssh": "<host>"}` when another machine keeps the runs. */
const settingsFile = NodePath.join(home, ".config", "t3-checks.json");
const settings = NodeFS.existsSync(settingsFile)
  ? (JSON.parse(NodeFS.readFileSync(settingsFile, "utf8")) as { ssh?: string })
  : {};

async function main(): Promise<string> {
  if (words[0] === "help" || words.includes("--help") || words.includes("-h")) return HELP;
  if (settings.ssh && words[0] !== "import") {
    const quoted = words.map((a) => `'${a.replaceAll("'", `'\\''`)}'`);
    const done = NodeChildProcess.spawnSync(
      "ssh",
      ["-o", "BatchMode=yes", settings.ssh, `checks ${quoted.join(" ")}`],
      { stdio: "inherit", windowsHide: true },
    );
    process.exit(done.status ?? 1);
  }
  const store = new CheckStore(
    process.env["T3_CHECKS_DB"] ??
      NodePath.join(
        process.env["T3CODE_HOME"] ?? NodePath.join(home, ".t3"),
        "checks",
        "checks.sqlite",
      ),
  );
  const watcher = hasGitHubApp(home) ? new GitHubWatcher(gitHubAppToken(home)) : null;
  if (words[0] === "collect") {
    if (watcher === null) throw new CheckAskError("Only the server with T3's GitHub App collects.");
    const done = await collect(store, watcher, { max: Number(words[1] ?? 300) });
    for (const p of done.problems) console.error(p);
    if (done.problems.length) process.exitCode = 1;
    return `Looked at ${done.repos} projects, read ${done.read} runs, ${done.waiting} still to read. ${done.left} GitHub requests left this hour.`;
  }
  if (words[0] === "import") {
    if (!words[1]) throw new CheckAskError("Which file?");
    return `Added ${importLandings(store, NodeFS.readFileSync(words[1], "utf8"))} landings.`;
  }
  return askChecks(store, words, watcher);
}

try {
  console.log(await main());
} catch (error) {
  if (!(error instanceof CheckAskError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
