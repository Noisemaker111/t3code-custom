// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a real store in a temp folder, through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  findPart,
  flatParts,
  handoff,
  readRun,
  timeByKind,
} from "../../../../packages/shared/src/checkRuns.ts";
import { CheckStore } from "./CheckStore.ts";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const at = (s: number, text: string) => `${new Date(T0 + s * 1000).toISOString()} ${text}`;
const step = (name: string, from: number, to: number) => ({
  name,
  state: "pass" as const,
  startedAt: T0 + from * 1000,
  endedAt: T0 + to * 1000,
});

const LOG = [
  at(0, "Current runner version"),
  at(2, "##[group]Run actions/checkout@v5"),
  at(4, "##[group]Run bun tools/check.ts"),
  at(4, "\u001b[36;1mbun tools/check.ts\u001b[0m"),
  at(4, "shell: /usr/bin/bash -e {0}"),
  at(64, "ok     60.0 s  build engine (cargo test --no-run)  (ok)"),
  at(66, "ok      2.0 s  rust engine lib engine  (47 pass / 1 fail / 3 skipped)"),
  at(66, "    1.90 s  a_slow_test  [engine lib engine]"),
  at(66, "rust took 62 s"),
  at(90, "ARK server: 664 of 811 recorded features match (trunk: 664)"),
  at(91, "(pass) a fast one [1.00ms]"),
  at(91, "(fail) a broken one [2.00ms]"),
  at(91, "Ran 2 tests across 1 file. [1.00s]"),
  at(92, "Post job cleanup."),
].join("\n");

const parts = readRun(
  [
    {
      name: "checks",
      state: "fail",
      startedAt: T0,
      endedAt: T0 + 93_000,
      steps: [
        step("Set up job", 0, 2),
        step("Run actions/checkout@v5", 2, 4),
        step("Everything", 4, 92),
        step("Post Run actions/checkout@v5", 92, 93),
      ],
      log: LOG,
    },
  ],
  T0,
);

NodeTest.it("says where a step's time went", () => {
  const all = flatParts(parts);
  const named = (name: string) => all.find((p) => p.name === name);
  NodeAssert.equal(named("Everything")?.command, "bun tools/check.ts");
  NodeAssert.equal(named("Compile engine")?.ms, 60_000);
  NodeAssert.equal(named("Compile engine")?.startMs, 4_000);
  const suite = named("engine lib engine");
  NodeAssert.deepEqual([suite?.passed, suite?.failed, suite?.skipped], [47, 1, 3]);
  NodeAssert.equal(suite?.children[0]?.name, "a_slow_test");
  NodeAssert.equal(named("ARK server score")?.passed, 664);
  NodeAssert.equal(named("2 Bun tests in 1 file")?.state, "fail");
  // 24 silent seconds before the score are shown, not hidden in the step.
  NodeAssert.ok(all.some((p) => p.kind === "quiet" && p.ms === 24_000));
  const kinds = Object.fromEntries(timeByKind(parts).map((k) => [k.kind, k.ms]));
  NodeAssert.equal(kinds["build"], 60_000);
  NodeAssert.equal(kinds["setup"], 4_000);
});

NodeTest.it("keeps a run, its log and what is copied", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checks-"));
  const store = new CheckStore(NodePath.join(dir, "checks.sqlite"));
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const run = {
    id: "game/7",
    repo: "game",
    check: "checks",
    title: "Faster",
    event: "push",
    branch: "main",
    commit: "abcdef1234",
    url: "https://example.com/7",
    state: "running" as const,
    startedAt: T0,
    ms: 0,
    detail: "waiting" as const,
  };
  NodeAssert.equal(store.putRuns([run]), true);
  NodeAssert.equal(store.waiting(5).length, 0);
  NodeAssert.equal(store.putRuns([{ ...run, state: "fail", ms: 93_000 }]), true);
  NodeAssert.equal(store.waiting(5).length, 1);
  store.putDetail(run.id, "log", parts, [LOG], { startedAt: T0, ms: 93_000 });
  // Seen again unchanged, it keeps what was read.
  NodeAssert.equal(store.putRuns([{ ...run, state: "fail", ms: 93_000 }]), false);
  const kept = store.find("7")!;
  NodeAssert.equal(kept.detail, "log");
  const build = flatParts(kept.parts).find((p) => p.kind === "build")!;
  NodeAssert.equal(findPart(kept.parts, build.id)?.ms, 60_000);
  NodeAssert.match(store.log(kept, build.id)!, /^ok {5}60\.0 s {2}build engine/);
  const text = handoff(kept, [build.id]);
  NodeAssert.match(text, /game\/7/);
  NodeAssert.match(text, /1 min/);
  NodeAssert.equal(store.checks(0)[0]?.medianMs, 93_000);
  const [score] = store.scores();
  NodeAssert.deepEqual([score?.name, score?.matched, score?.total], ["ARK server", 664, 811]);
});

NodeTest.it("prunes logs older than LOG_DAYS while keeping run metadata and scores", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checks-prune-"));
  const store = new CheckStore(NodePath.join(dir, "checks.sqlite"));
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const now = T0 + 120 * 86_400_000;
  const oldRun = {
    id: "game/1",
    repo: "game",
    check: "checks",
    title: "Old",
    event: "push",
    branch: "main",
    commit: "1111111111",
    url: "https://example.com/1",
    state: "pass" as const,
    startedAt: T0,
    ms: 93_000,
    detail: "log" as const,
  };
  const recentRun = {
    ...oldRun,
    id: "game/2",
    title: "Recent",
    commit: "2222222222",
    url: "https://example.com/2",
    startedAt: now - 5 * 86_400_000,
  };
  store.putRuns([oldRun, recentRun]);
  store.putDetail(oldRun.id, "log", parts, [LOG], { startedAt: oldRun.startedAt, ms: 93_000 });
  store.putDetail(recentRun.id, "log", parts, [LOG], {
    startedAt: recentRun.startedAt,
    ms: 93_000,
  });

  const pruned = store.pruneLogs(now);
  NodeAssert.equal(pruned.deleted, 1);

  const oldAfter = store.find("game/1")!;
  NodeAssert.equal(oldAfter.detail, "steps");
  NodeAssert.equal(store.log(oldAfter), null);
  NodeAssert.ok(oldAfter.parts.length > 0);

  const recentAfter = store.find("game/2")!;
  NodeAssert.equal(recentAfter.detail, "log");
  NodeAssert.ok(store.log(recentAfter) !== null);
  NodeAssert.equal(store.scores().length, 1);
});
