#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- a plain program that only reads and prints.
/**
 * Which chats the merge queue's comments of the last hours are for, asked of the code the server runs,
 * on its own store. Reads only and tells nobody. `node scripts/queue-comments.ts [hours] [--account]`:
 * GitHub is asked as the server asks it, with its App, or with this account's `gh`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2AppThread } from "@t3tools/contracts";

import { gitHubAppToken } from "../apps/server/src/github/GitHubAppToken.ts";
import { type GitHubRead, GitHubWatcher } from "../apps/server/src/github/GitHubWatcher.ts";
import { queueComments } from "../apps/server/src/orchestration-v2/queueComments.ts";

const words = process.argv.slice(2);
const hours = Number(words.find((word) => /^\d+$/.test(word)) ?? 3);
const home = process.env.T3CODE_HOME ?? NodePath.join(NodeOS.homedir(), ".t3");
const store = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"), {
  readOnly: true,
});
const threads = store
  .prepare(
    `SELECT payload_json FROM orchestration_v2_projection_threads
     WHERE deleted_at IS NULL AND archived_at IS NULL
       AND json_type(payload_json, '$.pullRequests[0]') IS NOT NULL`,
  )
  .all()
  .map((row) => JSON.parse(String(row.payload_json)) as OrchestrationV2AppThread);
store.close();

const account: GitHubRead = async (path) => ({
  status: 200,
  headers: {},
  body: NodeChildProcess.execFileSync("gh", ["api", path.slice(1)], { maxBuffer: 64 << 20 }),
});
const ask = words.includes("--account")
  ? account
  : new GitHubWatcher(gitHubAppToken(NodeOS.homedir())).read;
const read: GitHubRead = async (path) => {
  const answer = await ask(path);
  const said = String(answer.body);
  const all: unknown = answer.status === 200 ? JSON.parse(said) : null;
  const what = Array.isArray(all)
    ? `${all.length} comments, ${said.split("<!-- queue ").length - 1} of the queue`
    : said.slice(0, 200);
  console.log(`${path.split("?")[0]}: ${answer.status}, ${what}`);
  return answer;
};
const now = Date.now();
const { comments, failures } = await queueComments(read, threads, now - hours * 3_600_000, now);
for (const failure of failures) console.log(`FAILED ${failure}`);
const titles = new Map(threads.map(({ id, title }) => [id, title]));
for (const { threadId, summary, text } of comments) {
  const url = text.slice(text.lastIndexOf("\n") + 1);
  console.log(`${threadId} (${titles.get(threadId)}): ${url} ${summary}`);
}
console.log(`${comments.length} to tell, from ${threads.length} chats with pull requests`);
