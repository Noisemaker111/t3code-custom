// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { CommandId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import { GitHubGateway } from "../github/GitHubGateway.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";

import { mayBeNews, pullRequestNews } from "./pullRequestNews.ts";
import { resolveAutoSettlementAt } from "./ThreadSettlementService.ts";

const at = (minute) => `2026-12-28T10:${String(minute).padStart(2, "0")}:00Z`;
const time = (minute) => DateTime.makeUnsafe(at(minute));
const now = Date.parse(at(30));

/** A thread whose latest run went from minute 10 to minute 20. */
const idle = (change = {}) => ({
  archivedAt: null,
  settledOverride: null,
  lineage: { relationshipToParent: null },
  status: "completed",
  createdAt: time(1),
  latestResumingMessageAt: time(10),
  latestUserMessageAt: time(10),
  latestRunId: "run",
  latestRunRequestedAt: time(10),
  latestRunStartedAt: time(10),
  latestRunCompletedAt: time(20),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  goal: null,
  ...change,
});
const link = (snapshot, change = {}) => ({
  host: "github.com",
  repository: "o/r",
  number: 1,
  url: "https://github.com/o/r/pull/1",
  source: "created",
  linkedAt: at(12),
  snapshot: { state: "open", baseBranch: "main", syncedAt: at(25), ...snapshot },
  stack: null,
  ...change,
});
const red = link({ checksState: "failing" });
const run = (name, conclusion, minute) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  completed_at: conclusion === null ? null : at(minute),
});
/** GitHub as the watcher gives it, with these check runs on the head. */
const gitHub = (runs) => async (path) => ({
  status: 200,
  headers: {},
  body: Buffer.from(
    JSON.stringify(
      path.endsWith("pulls/1")
        ? { head: { sha: "abc" } }
        : path.includes("check-runs")
          ? { check_runs: runs }
          : { statuses: [] },
    ),
  ),
});
const news = (thread, one, runs = []) => pullRequestNews(gitHub(runs), thread, [one], now);

NodeTest.test("checks that ended red are told by name, once all of them ended", async () => {
  const failed = [run("types", "failure", 25), run("lint", "success", 26)];
  NodeAssert.deepEqual(await news(idle(), red, failed), [
    "The checks of https://github.com/o/r/pull/1 ended red: types.",
  ]);
  NodeAssert.deepEqual(await news(idle(), red, [...failed, run("tests", null)]), []);
  NodeAssert.equal(mayBeNews(red, now), true);
  NodeAssert.equal(mayBeNews(link({ checksState: "passing" }), now), false);
});

NodeTest.test("the run that is told makes the news old", async () => {
  const told = idle({ latestRunRequestedAt: time(27), latestRunCompletedAt: time(28) });
  NodeAssert.deepEqual(await news(told, red, [run("types", "failure", 25)]), []);
});

NodeTest.test("a thread that works, was stopped or already listens is told nothing", async () => {
  const failed = [run("types", "failure", 25)];
  for (const change of [
    { status: "running" },
    { status: "queued" },
    { latestRunStopRequested: true },
    { settledOverride: "settled" },
    { pendingBackgroundTasks: [{ kind: "command", awaited: true }] },
    { pendingBackgroundTasks: [{ kind: "command", command: "gh pr checks 1 --watch" }] },
  ]) {
    NodeAssert.deepEqual(await news(idle(change), red, failed), [], JSON.stringify(change));
  }
  NodeAssert.deepEqual(await news(idle(), { ...red, source: "manual" }, failed), []);
});

NodeTest.test("a merge is told only while the goal is open", async () => {
  const merged = link({ state: "merged", mergedAt: at(25) });
  NodeAssert.deepEqual(await news(idle(), merged), []);
  NodeAssert.deepEqual(await news(idle({ goal: { status: "complete" } }), merged), []);
  NodeAssert.equal((await news(idle({ goal: { status: "active" } }), merged)).length, 1);
});

NodeTest.test(
  "a refused pull request is told, and settles its thread only after that",
  async () => {
    const closed = link({ state: "closed", closedAt: at(25) });
    const settles = (thread) =>
      resolveAutoSettlementAt({
        thread: { ...thread, pullRequests: [closed] },
        pullRequest: null,
        nowMs: now,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      }) !== null;
    const told = idle({ latestRunRequestedAt: time(26), latestRunCompletedAt: time(27) });
    NodeAssert.equal((await news(idle(), closed)).length, 1);
    NodeAssert.equal(settles(idle()), false);
    NodeAssert.deepEqual(await news(told, closed), []);
    NodeAssert.equal(settles(told), true);
    const conflict = link({ mergeability: "conflicting", conflictingSince: at(25) });
    NodeAssert.equal((await news(idle(), conflict)).length, 1);
    NodeAssert.deepEqual(await news(told, conflict), []);
  },
);

const sweepWithRedChecks = Effect.fn("pullRequestNews.sweepWithRedChecks")(
  function* () {
    const agent = yield* FakeAgent.make;
    const failed = { runs: [] };
    const read = (path) => gitHub(failed.runs)(path);
    const hosts = Layer.mergeAll(
      Layer.succeed(GitHubGateway, { read }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => crypto.getRandomValues(new Uint8Array(size))),
      ),
      gitManagerTestLayer(),
      pullRequestServiceTestLayer({
        invalidate: () => Effect.void,
        summary: (input) =>
          Effect.succeed({
            ...input,
            provider: "github",
            title: "Cut the checks",
            url: red.url,
            state: "open",
            headBranch: "feature",
            baseBranch: "main",
            updatedAt: at(25),
            checksState: failed.runs.length > 0 ? "failing" : "pending",
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const sweep = Effect.andThen(reactor.requestSync(red), reactor.drain);
      yield* FakeAgent.createThread();
      yield* FakeAgent.send("Open the pull request");
      const first = yield* agent.next;
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("command:link"),
        threadId: FakeAgent.threadId,
        host: red.host,
        repository: red.repository,
        number: red.number,
        url: red.url,
        source: "created",
      });
      const requestedAt = yield* FakeAgent.until(
        "the first run",
        (one) => one.runs[0]?.requestedAt,
      );
      const failedAt = DateTime.formatIso(DateTime.add(requestedAt, { milliseconds: 1 }));
      failed.runs = [{ ...run("types", "failure", 0), completed_at: failedAt }];
      yield* sweep;
      yield* first.complete;
      const { runs } = yield* FakeAgent.until(
        "the end of the first run",
        (projection) => projection.runs[0].status === "completed" && projection,
      );
      NodeAssert.equal(runs.length, 1, "nothing is told while it works");
      yield* sweep;
      const told = yield* agent.next;
      NodeAssert.match(told.input.message.text, /ended red: types/);
      yield* told.complete;
      yield* FakeAgent.until("the end", (one) => one.runs[1]?.status === "completed");
      yield* sweep;
      yield* sweep;
      yield* FakeAgent.until("no third run", (one) => one.runs.length === 2);
    }).pipe(
      Effect.provide(
        PullRequestSyncReactor.layer.pipe(
          Layer.provideMerge(FakeAgent.layer(agent.registry)),
          Layer.provide(hosts),
        ),
      ),
    );
  },
  Effect.timeout("30 seconds"),
  Effect.scoped,
);

NodeTest.test("the sweep tells an idle thread once, in a turn of its own", () =>
  Effect.runPromise(sweepWithRedChecks()),
);
