import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { outsideWait, refusedWait } from "./outsideWait.ts";

const nothing = {
  folder: null,
  repository: null,
  runs: [],
  pulls: [],
  seconds: 0,
  unnamed: false,
  branch: false,
};

NodeTest.it("knows the commands chats really wait with", () => {
  const cases: ReadonlyArray<readonly [string, object]> = [
    // The two that held a box for most of an hour on 2026-12-28.
    [
      `cd /w/mc-hyper; timeout 280 bash -c 'until [ "$(gh pr view 380 --json state -q .state)" = MERGED ] || [ "$(gh run view 52303611205 --json status -q .status)" = completed ]; do read -t 30 <> <(:) || :; done'; for n in 375 378; do gh pr view $n --json number,state -q '"\\(.number) \\(.state)"'; done`,
      {
        folder: "/w/mc-hyper",
        runs: ["52303611205"],
        pulls: [{ number: "380", checks: false }],
      },
    ],
    [
      `id=$(gh run list --workflow queue.yml --limit 1 --json databaseId -q '.[0].databaseId'); [ -n "$id" ] && gh run watch "$id" | tail -5`,
      { unnamed: true },
    ],
    ["gh run watch 12 --exit-status > /dev/null 2>&1; echo done", { runs: ["12"] }],
    [
      "gh pr checks 7 --watch -R Own/Repo | tail -3",
      { repository: "own/repo", pulls: [{ number: "7", checks: true }] },
    ],
    ["sleep 240; gh run view 12 --json status", { runs: ["12"] }],
    ["sleep 20m && date", { seconds: 1200 }],
    [
      "while ! gh run view 9 --json conclusion | grep -q success; do sleep 20; done",
      { runs: ["9"] },
    ],
    // Held a box on 2026-12-28 until another chat's recording was on the branch.
    [
      `until git fetch -q origin main && git ls-tree -r --name-only origin/main truth-pack/recordings/numbers | grep -q "/riding"; do sleep 60; done; git log origin/main --oneline -3`,
      { branch: true },
    ],
  ];
  for (const [text, expected] of cases) {
    NodeAssert.deepEqual(outsideWait(text), { ...nothing, ...expected }, text);
  }
});

NodeTest.it("refuses only a wait that T3 could do in the chat's place", () => {
  NodeAssert.match(refusedWait("gh run watch 12", false) ?? "", /run_in_background/);
  NodeAssert.equal(refusedWait("gh run watch 12", true), undefined);
  NodeAssert.match(refusedWait("gh run watch $id", true) ?? "", /number/);
  const branch = "until git fetch -q && git log origin/main | grep -q x; do sleep 60; done";
  for (const inBackground of [true, false]) {
    NodeAssert.match(refusedWait(branch, inBackground) ?? "", /t3_thread_send/);
  }
  for (const command of ["bun test", "git fetch -q origin main; git log -3 origin/main"]) {
    NodeAssert.equal(refusedWait(command, false), undefined, command);
  }
});

NodeTest.it("leaves everything else in its box", () => {
  for (const text of [
    "gh pr view 7 --json state",
    "sleep 5; gh pr checks 7",
    "gh run watch 12 && bun test",
    "gh run watch 12 > log.txt",
    "gh run watch 12 & bun dev",
    "sleep 600; $(make)",
    "until curl -s localhost:3000; do sleep 2; done",
    "while pgrep build; do sleep 5; done",
    "until [ -f out ]; do sleep 5; done",
    "gh run watch 12; gh pr merge 7",
    "sleep 100 `rm x`",
    "gh pr checks 7 --watch; rm -rf x",
    "until [ $(gh pr view 7 --json reviewDecision) = APPROVED ]; do sleep 30; done",
    "gh run watch 12 -R a/b; gh run watch 13 -R c/d",
    "sleep 600 <<E\nE",
    "echo 'sleep 600",
    "git fetch; git log -1",
    "until git fetch && git merge origin/main; do sleep 60; done",
    "until git push; do sleep 60; done",
  ]) {
    NodeAssert.equal(outsideWait(text), null, text);
  }
});
