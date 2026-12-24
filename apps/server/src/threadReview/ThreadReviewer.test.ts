import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as BackgroundModel from "../backgroundModel/BackgroundModel.ts";
import * as SemanticMemory from "../memory/SemanticMemory.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PapercutIssues from "../papercuts/PapercutIssues.ts";
import * as PapercutStore from "../papercuts/PapercutStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type ReviewOutput, statedByUser } from "./prompt.ts";
import * as ThreadReviewer from "./ThreadReviewer.ts";
import { chunkTranscript, distillTranscript } from "./transcript.ts";

const projectId = ProjectId.make("project-blood");
const project = { id: projectId, title: "blood", workspaceRoot: "/work/blood" };
const threadId = ThreadId.make("thread-a");

const item = (ordinal: number, type: string, fields: object) =>
  ({ type, ordinal, status: "completed", ...fields }) as unknown as OrchestrationV2TurnItem;
const user = (ordinal: number, text: string, createdBy = "user") =>
  item(ordinal, "user_message", { text, createdBy });
const command = (ordinal: number, input: string, exitCode = 0, output = "") =>
  item(ordinal, "command_execution", { input, exitCode, output });

const card = (name: string, where = "") => ({
  title: `${name} title`,
  where,
  problem: "x",
  fix: "y",
});
const found: ReviewOutput = {
  memories: ["blood: land with door"],
  papercuts: [card("papercut")],
  staleDocs: [card("stale", "AGENTS.md")],
  issues: [card("issue")],
};

const stub = <I, S>(tag: Context.Key<I, S>, service: Partial<S>) =>
  Layer.succeed(tag, service as S);

const harness = () => {
  const state = {
    items: [] as ReadonlyArray<OrchestrationV2TurnItem>,
    prompts: [] as Array<string>,
    notes: [] as Array<string>,
    filed: [] as Array<string>,
    failures: 0,
  };
  const layer = ThreadReviewer.layer.pipe(
    Layer.provideMerge(PapercutStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    Layer.provide(
      Layer.mergeAll(
        stub(Orchestrator.OrchestratorV2, { streamDomainEvents: Stream.empty }),
        stub(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: () => Effect.sync(() => ({ turnItems: state.items }) as never),
          getThreadShell: () => Effect.succeed({ projectId, deletedAt: null } as never),
        }),
        stub(ProjectService.ProjectService, {
          listShells: () => Effect.succeed([project] as never),
        }),
        stub(BackgroundModel.BackgroundModel, {
          review: (input) =>
            Effect.suspend(() => {
              if (state.failures > 0) {
                state.failures--;
                return Effect.fail(new BackgroundModel.BackgroundModelError({ message: "429" }));
              }
              state.prompts.push(input.digest);
              return Effect.succeed({ value: found as never, model: "free", millis: 5 });
            }),
        }),
        Layer.succeed(SemanticMemory.SemanticMemory, {
          recall: () => Effect.die("unused"),
          remember: (notes) =>
            Effect.sync(() => {
              state.notes.push(...notes.map((note) => note.note));
              return [];
            }),
        }),
        stub(PapercutIssues.PapercutIssues, {
          create: (id) => Effect.sync(() => (state.filed.push(id), "url")),
        }),
        ServerSettings.layerTest({ papercutAutoIssues: true }),
        NodeServices.layer,
        ServerConfig.layerTest("/repo", { prefix: "thread-review-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
  return { state, layer };
};

it("keeps every step, clips long bodies and splits long threads", () => {
  const chunks = chunkTranscript(
    [
      user(1, "fix it"),
      item(2, "reasoning", { text: "the flag is missing" }),
      command(3, "blood build", 1, `${"o".repeat(5_000)} error: need 0.0.21`),
      item(4, "dynamic_tool", { toolName: "door", input: {}, output: "ok" }),
      user(5, "also do this", "agent"),
    ],
    1_000,
  );
  const text = chunks.map((chunk) => chunk.text).join("\n");
  assert.match(text, /USER: fix it[\s\S]*THOUGHT: the flag[\s\S]*exit 1[\s\S]*TOOL door/);
  assert.include(text, "error: need 0.0.21");
  assert.include(text, "PROMPT FROM AN AGENT: also do this");
  assert.isAbove(chunks.length, 1);
  assert.equal(chunks.at(-1)?.lastOrdinal, 5);
  assert.equal(chunks.map((chunk) => chunk.humanText).join(""), "fix it");
});

it("takes a rule only in the user's own words", () => {
  const said = "From now on, always land with door.";
  assert.isTrue(statedByUser("always land with door", said));
  assert.isFalse(statedByUser("never push to main", said));
  assert.isFalse(statedByUser("land with door", said));
});

it("reviews on settle, archive, compaction and handoff only", () => {
  const event = (type: string, payload: object = {}) =>
    ThreadReviewer.reviewPoint({ type, payload } as unknown as OrchestrationV2DomainEvent);
  assert.deepStrictEqual(event("thread.settled"), {});
  assert.deepStrictEqual(event("thread.archived"), {});
  assert.deepStrictEqual(
    event("turn-item.updated", { type: "compaction", status: "completed", ordinal: 7 }),
    { upTo: 7 },
  );
  assert.deepStrictEqual(
    event("turn-item.updated", { type: "handoff", status: "completed", ordinal: 9 }),
    { upTo: 9 },
  );
  assert.isUndefined(event("run.updated", { status: "completed" }));
});

it("distills long threads into one compact high-signal digest pairing failures with fixes", () => {
  const distilled = distillTranscript({
    project: "blood",
    title: "Fix build",
    items: [
      user(1, "<context-hints>noise</context-hints>fix the build"),
      command(2, "blood build", 1, "error: need 0.0.21"),
      command(3, "blood toolchain use 0.0.21", 0, "ok"),
      item(4, "assistant_message", { text: "Switched toolchain to 0.0.21 and build passed." }),
    ],
  });
  assert.include(distilled.digest, "USER: fix the build");
  assert.notInclude(distilled.digest, "<context-hints>");
  assert.include(distilled.digest, "FAIL ($ blood build, exit=1)");
  assert.include(distilled.digest, "-> RECOVERED: $ blood toolchain use 0.0.21");
  assert.include(distilled.digest, "FINAL REPLY: Switched toolchain to 0.0.21");
  assert.equal(distilled.lastOrdinal, 4);
  assert.equal(distilled.humanText, "fix the build");
  assert.isTrue(distilled.hasWork);
});

it.effect("reviews each item once and sorts what it finds", () => {
  const { state, layer } = harness();
  return Effect.gen(function* () {
    const reviewer = yield* ThreadReviewer.ThreadReviewer;
    const store = yield* PapercutStore.PapercutStore;
    state.items = [user(1, "first ask"), command(2, "first-command", 1, "boom")];
    yield* reviewer.review(threadId, 2);
    yield* reviewer.review(threadId);
    assert.strictEqual(state.prompts.length, 1);

    state.items = [...state.items, user(3, "second ask"), command(4, "second-command", 1, "err")];
    yield* reviewer.review(threadId);
    assert.strictEqual(state.prompts.length, 2);
    assert.include(state.prompts[1], "second-command");
    assert.notInclude(state.prompts[1], "first-command");

    const cards = yield* store.list;
    assert.deepStrictEqual(cards.map((card) => card.category).toSorted(), [
      "issue",
      "papercut",
      "stale_doc",
    ]);
    assert.strictEqual(cards.find((card) => card.category === "stale_doc")?.target, "AGENTS.md");
    assert.strictEqual(cards[0]?.occurrences, 2);
    assert.deepStrictEqual(state.filed, ["issue-title"]);
    assert.strictEqual(state.notes.length, 2);
  }).pipe(Effect.provide(layer));
});

it.effect("retries a rate limited review without skipping anything", () => {
  const { state, layer } = harness();
  return Effect.gen(function* () {
    const reviewer = yield* ThreadReviewer.ThreadReviewer;
    state.items = [user(1, "ask"), command(2, "the-command", 1, "boom")];
    state.failures = 1;
    const review = yield* Effect.forkChild(reviewer.review(threadId));
    for (let index = 0; index < 20; index++) yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(review);
    assert.strictEqual(state.prompts.length, 1);
    assert.include(state.prompts[0], "the-command");
  }).pipe(Effect.provide(layer));
});
