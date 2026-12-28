// oxlint-disable effecttsgo/extends-native-error, effecttsgo/global-date -- `node scripts/checks.ts` runs this file with no packages installed.
// The words of the `checks` command and what each answers. The command prints it; T3's `t3_checks`
// tool returns it, so a chat in its own box, which cannot reach the store, asks in the same words.
import * as NodeUtil from "node:util";

import {
  clockText,
  handoff,
  type CheckDetail,
  type CheckRun,
} from "../../../../packages/shared/src/checkRuns.ts";
import type { GitHubWatcher } from "../github/GitHubWatcher.ts";
import { readNow, type CheckStore } from "./CheckStore.ts";

export const CHECKS_HELP = `scores                   each product's newest score and the run it came from
list (or nothing)        newest runs            --longest   biggest first
totals                   each check's usual and longest time, most time first
show <run>               the breakdown of one run
show <run> <part…>       those parts, as the page copies them        --log   with their log
log <run> [part]         the log itself

Narrow with --repo OpenARK, --check queue, --state fail, --days 7, --find words, -n 40. --json for data.
A run is "OpenARK/52146784211" or just the number. The Checks page links to the same ids.`;

/** What was asked for is not there, or the words make no sense: said plainly to whoever asked. */
export class CheckAskError extends Error {}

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

const parse = (words: ReadonlyArray<string>) => {
  try {
    return NodeUtil.parseArgs({
      args: [...words],
      allowPositionals: true,
      options: {
        longest: { type: "boolean" },
        repo: { type: "string" },
        check: { type: "string" },
        state: { type: "string" },
        days: { type: "string" },
        find: { type: "string" },
        n: { type: "string", short: "n", default: "30" },
        log: { type: "boolean" },
        json: { type: "boolean" },
      },
    });
  } catch (error) {
    throw new CheckAskError(`${(error as Error).message}\n\n${CHECKS_HELP}`);
  }
};

export async function askChecks(
  store: CheckStore,
  words: ReadonlyArray<string>,
  /** Reads a run GitHub has and the store does not yet. */
  gh: GitHubWatcher | null,
): Promise<string> {
  const { values, positionals } = parse(words);
  const [command = "list", ...rest] = positionals;
  const sinceMs = values.days ? Date.now() - Number(values.days) * 86_400_000 : undefined;
  const limit = Number(values.n);
  const found = async (id: string | undefined): Promise<CheckDetail> => {
    if (!id) throw new CheckAskError("Which run? `list` names them.");
    const run = store.find(id);
    if (!run) throw new CheckAskError(`No run ${id} here yet. New runs are read every 10 minutes.`);
    if (run.detail !== "waiting" || run.state === "running" || gh === null) return run;
    await readNow(store, gh, run);
    return store.find(id) ?? run;
  };
  switch (command) {
    case "scores": {
      const rows = store.scores().filter((s) => !values.repo || s.repo === values.repo);
      if (values.json) return JSON.stringify(rows);
      const text = rows.map((s) =>
        [
          `${s.matched} of ${s.total}`.padStart(12),
          s.name.padEnd(24),
          when.format(s.at).padEnd(17),
          `${s.run} on ${s.branch}`,
          s.whole ? "" : "only some of the recordings, not the score",
        ]
          .join("  ")
          .trimEnd(),
      );
      return text.join("\n") || "No run has given a score yet.";
    }
    case "list": {
      const { total, runs } = store.list({
        repo: values.repo,
        check: values.check,
        state: values.state,
        text: values.find,
        sinceMs,
        longest: values.longest,
        limit,
      });
      if (values.json) return JSON.stringify(runs);
      return `${runs.map(line).join("\n") || "No runs match."}\n\n${runs.length} of ${total.toLocaleString("en-US")} runs`;
    }
    case "totals": {
      const rows = store.checks(sinceMs ?? 0).filter((c) => !values.repo || c.repo === values.repo);
      if (values.json) return JSON.stringify(rows);
      const text = rows
        .slice(0, limit)
        .map((c) =>
          [
            `${clockText(c.totalMs).padStart(12)} total`,
            `${clockText(c.medianMs).padStart(12)} usual`,
            `${clockText(c.longestMs).padStart(12)} longest`,
            `${String(c.runs).padStart(5)} runs ${String(c.failed).padStart(4)} failed`,
            `${c.repo} · ${c.check}`,
          ].join("  "),
        );
      return text.join("\n");
    }
    case "show": {
      const run = await found(rest[0]);
      if (values.json) return JSON.stringify(run);
      const parts = rest.slice(1);
      const logs = values.log
        ? Object.fromEntries(parts.map((id) => [id, store.log(run, id) ?? "No log kept."]))
        : {};
      return handoff(run, parts, logs);
    }
    case "log": {
      const run = await found(rest[0]);
      return store.log(run, rest[1]) ?? "No log kept.";
    }
    default:
      throw new CheckAskError(`No such command: ${command}\n\n${CHECKS_HELP}`);
  }
}
