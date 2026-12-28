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
import { queueComments } from "./queueComments.ts";

const at = (minute) => `2026-12-28T10:${String(minute).padStart(2, "0")}:00Z`;
const now = Date.parse(at(30));
const link = (change = {}, snapshot = {}) => ({
  host: "github.com",
  repository: "O/r",
  number: 1,
  url: "https://github.com/O/r/pull/1",
  source: "created",
  linkedAt: at(1),
  snapshot: { state: "open", baseBranch: "main", syncedAt: at(5), ...snapshot },
  stack: null,
  ...change,
});
const comment = (body, minute, change = {}) => ({
  body,
  created_at: at(minute),
  issue_url: "https://api.github.com/repos/O/r/issues/1",
  user: { login: "github-actions[bot]" },
  ...change,
});
const LOST = "**Trunk lost features or tests since this merged.**\n\n    LOST tests: one";
/** GitHub's list of a repository's comments: the newest first. */
const answer = (comments) => ({
  status: 200,
  headers: {},
  body: Buffer.from(JSON.stringify(comments.toReversed())),
});
const told = async (comments, threads = [{ id: "a", pullRequests: [link()] }]) =>
  (await queueComments(async () => answer(comments), threads, Date.parse(at(10)), now)).comments;

NodeTest.test("a loss on trunk is told after the merge, and has one key", async () => {
  const merged = [{ id: "a", pullRequests: [link({}, { state: "merged", mergedAt: at(12) })] }];
  const [first, second] = await told(
    [
      comment("**Not merged: conflict.**\n\n<!-- queue conflict aaa -->", 11),
      comment(`${LOST}\n\n<!-- queue trunk aaa -->`, 16),
      comment(`${LOST}\n\n<!-- queue trunk bbb -->`, 20),
    ],
    merged,
  );
  NodeAssert.equal(first.text, `${LOST}\n\nhttps://github.com/O/r/pull/1`);
  NodeAssert.equal(first.summary, "Trunk lost features or tests since this merged.");
  NodeAssert.equal(second.key, first.key);
});

NodeTest.test("only the queue's own new comments are told", async () => {
  const mark = "Do it.\n\n<!-- queue red checks aaa -->";
  NodeAssert.deepEqual(await told([comment(mark, 20, { user: { login: "someone" } })]), []);
  NodeAssert.deepEqual(await told([comment("Looks good", 20)]), []);
  NodeAssert.deepEqual(await told([comment(mark, 9)]), []);
  const again = await told([comment(mark, 20), comment(mark.replace("aaa", "bbb"), 25)]);
  NodeAssert.notEqual(again[0].key, again[1].key);
});

NodeTest.test("the chat that opened it hears it, not one that only linked it", async () => {
  const one = [comment("Red.\n\n<!-- queue red checks aaa -->", 20)];
  const chat = (id, source) => ({ id, pullRequests: [link({ source })] });
  const heard = async (threads) => (await told(one, threads)).map(({ threadId }) => threadId);
  NodeAssert.deepEqual(await heard([chat("a", "agent"), chat("b", "created")]), ["b"]);
  NodeAssert.deepEqual(await heard([chat("a", "agent"), chat("b", "manual")]), ["a"]);
});

NodeTest.test("a repository that cannot be read does not stop the others", async () => {
  const threads = [{ id: "a", pullRequests: [link(), link({ repository: "O/gone" })] }];
  const read = async (path) =>
    path.startsWith("/repos/o/gone/")
      ? { status: 404, headers: {}, body: Buffer.from("{}") }
      : answer([comment("Red.\n\n<!-- queue red checks aaa -->", 20)]);
  const { comments, repositories, failures } = await queueComments(read, threads, 0, now);
  NodeAssert.equal(comments.length, 1);
  NodeAssert.deepEqual([...repositories], ["o/r"]);
  NodeAssert.deepEqual(failures, ["o/gone: GitHub answered 404"]);
});

const tellsWorkingAndSettled = Effect.fn("queueComments.tellsWorkingAndSettled")(
  function* () {
    const agent = yield* FakeAgent.make;
    const comments = [];
    const one = link();
    const write = Effect.fnUntraced(function* (body) {
      comments.push(comment(body, 0, { created_at: DateTime.formatIso(yield* DateTime.now) }));
    });
    const hosts = Layer.mergeAll(
      Layer.succeed(GitHubGateway, {
        read: async (path) =>
          path.includes("/issues/comments")
            ? answer(comments)
            : { status: 200, headers: {}, body: Buffer.from("{}") },
      }),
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
            url: one.url,
            state: "open",
            headBranch: "feature",
            baseBranch: "main",
            updatedAt: at(25),
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const sweep = Effect.andThen(reactor.requestSync(one), reactor.drain);
      yield* FakeAgent.createThread();
      yield* FakeAgent.send("Open the pull request");
      const first = yield* agent.next;
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("command:link"),
        threadId: FakeAgent.threadId,
        host: one.host,
        repository: one.repository,
        number: one.number,
        url: one.url,
        source: "created",
      });
      yield* write("**Not merged: its checks failed**\n\n<!-- queue red checks aaa -->");
      yield* sweep;
      NodeAssert.match(yield* agent.steered, /its checks failed/);
      yield* write("**Not merged: conflict**\n\n<!-- queue conflict bbb -->");
      yield* sweep;
      NodeAssert.match(yield* agent.steered, /conflict/);
      yield* first.complete;
      yield* FakeAgent.until("the end", (now) => now.runs[0].status === "completed");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("command:settle"),
        threadId: FakeAgent.threadId,
      });
      yield* write(`${LOST}\n\n<!-- queue trunk aaa -->`);
      yield* sweep;
      const second = yield* agent.next;
      NodeAssert.match(second.input.message.text, /LOST tests: one/);
      yield* second.complete;
      yield* FakeAgent.until("the second end", (now) => now.runs.at(-1).status === "completed");
      const { runs } = yield* FakeAgent.until("the runs", (now) => now);
      yield* write(`${LOST}\n\n<!-- queue trunk bbb -->`);
      yield* sweep;
      yield* FakeAgent.until("no further run", (now) => now.runs.length === runs.length);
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

NodeTest.test("a comment joins the turn at work, and wakes a settled chat once", () =>
  Effect.runPromise(tellsWorkingAndSettled()),
);
