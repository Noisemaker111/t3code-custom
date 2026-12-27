#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- runs as plain `node` with no packages installed.
// The Checks page in a terminal: every check run of every project, the same parts, the same ids and
// the same text the page's Copy button gives.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  CheckStore,
  collect,
  importLandings,
  readNow,
} from "../apps/server/src/checks/CheckStore.ts";
import {
  clockText,
  handoff,
  type CheckDetail,
  type CheckRun,
} from "../packages/shared/src/checkRuns.ts";

const HELP = `checks: every check run of every project, and where its time went

  checks                      newest runs            --longest   biggest first
  checks totals               each check's usual and longest time, most time first
  checks show <run>           the breakdown of one run
  checks show <run> <part…>   those parts, as the page copies them        --log   with their log
  checks log <run> [part]     the log itself
  checks collect              bring in new runs from GitHub now           --max 300
  checks import <times.jsonl> add landings of the old gate

Narrow with --repo OpenARK, --check queue, --state fail, --days 7, --find words, -n 40. --json for data.
A run is "OpenARK/52146784211" or just the number. The page links to the same ids.
`;

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    longest: { type: "boolean" },
    repo: { type: "string" },
    check: { type: "string" },
    state: { type: "string" },
    days: { type: "string" },
    find: { type: "string" },
    n: { type: "string", short: "n", default: "30" },
    max: { type: "string", default: "300" },
    log: { type: "boolean" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const [command = "list", ...rest] = positionals;

const home = NodeOS.homedir();
/** `{"ssh": "<host>"}` when another machine keeps the runs. */
const settingsFile = NodePath.join(home, ".config", "t3-checks.json");
const settings = NodeFS.existsSync(settingsFile)
  ? (JSON.parse(NodeFS.readFileSync(settingsFile, "utf8")) as { ssh?: string })
  : {};

const when = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Detroit",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const line = (r: CheckRun) =>
  [
    clockText(r.ms).padStart(12),
    r.state.padEnd(9),
    when.format(r.startedAt).padEnd(17),
    r.id.padEnd(34),
    `${r.check} · ${r.title.slice(0, 70)}`,
  ].join("  ");

function fail(text: string): never {
  console.error(text);
  process.exit(1);
}

async function main(): Promise<void> {
  if (values.help || command === "help") return console.log(HELP);
  if (settings.ssh && command !== "import") {
    const quoted = process.argv.slice(2).map((a) => `'${a.replaceAll("'", `'\\''`)}'`);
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
  const found = async (id: string | undefined): Promise<CheckDetail> => {
    if (!id) fail("Which run? `checks` lists them.");
    const run = store.find(id) ?? fail(`No run ${id} here. \`checks collect\` brings in new ones.`);
    if (run.detail !== "waiting" || run.state === "running") return run;
    await readNow(store, run);
    return store.find(id)!;
  };
  const sinceMs = values.days ? Date.now() - Number(values.days) * 86_400_000 : undefined;
  switch (command) {
    case "list": {
      const { total, runs } = store.list({
        repo: values.repo,
        check: values.check,
        state: values.state,
        text: values.find,
        sinceMs,
        longest: values.longest,
        limit: Number(values.n),
      });
      if (values.json) return console.log(JSON.stringify(runs));
      console.log(runs.map(line).join("\n") || "No runs match.");
      return console.log(`\n${runs.length} of ${total.toLocaleString("en-US")} runs`);
    }
    case "totals": {
      const rows = store.checks(sinceMs ?? 0).filter((c) => !values.repo || c.repo === values.repo);
      if (values.json) return console.log(JSON.stringify(rows));
      for (const c of rows.slice(0, Number(values.n)))
        console.log(
          [
            `${clockText(c.totalMs).padStart(12)} total`,
            `${clockText(c.medianMs).padStart(12)} usual`,
            `${clockText(c.longestMs).padStart(12)} longest`,
            `${String(c.runs).padStart(5)} runs ${String(c.failed).padStart(4)} failed`,
            `${c.repo} · ${c.check}`,
          ].join("  "),
        );
      return;
    }
    case "show": {
      const run = await found(rest[0]);
      if (values.json) return console.log(JSON.stringify(run));
      const parts = rest.slice(1);
      const logs = values.log
        ? Object.fromEntries(parts.map((id) => [id, store.log(run, id) ?? "No log kept."]))
        : {};
      return console.log(handoff(run, parts, logs));
    }
    case "log": {
      const run = await found(rest[0]);
      return console.log(store.log(run, rest[1]) ?? "No log kept.");
    }
    case "collect": {
      const done = await collect(store, { max: Number(values.max) });
      for (const p of done.problems) console.error(p);
      console.log(
        `Looked at ${done.repos} projects, read ${done.read} runs, ${done.waiting} still to read. ${done.left} GitHub requests left this hour.`,
      );
      if (done.problems.length) process.exitCode = 1;
      return;
    }
    case "import": {
      const file = rest[0] ?? fail("Which file?");
      const added = importLandings(store, NodeFS.readFileSync(file, "utf8"));
      return console.log(`Added ${added} landings.`);
    }
    default:
      fail(`No such command: ${command}\n\n${HELP}`);
  }
}

await main();
