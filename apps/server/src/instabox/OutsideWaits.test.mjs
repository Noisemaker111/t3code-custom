// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as FakeAgent from "../../testkit/FakeAgent.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { InstaBoxThreadManager } from "./InstaBoxThreadManager.ts";
import { makeOutsideWaits, OutsideWaits, wakeEnded } from "./OutsideWaits.ts";

const own = { own: new Set(["me/mine"]), read: new Set() };
/** GitHub with one run that ends when told, and a T3 state folder. */
function world() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-waits-"));
  const run = { status: "in_progress", conclusion: null };
  const read = async (path) => {
    NodeAssert.equal(path, "/repos/me/mine/actions/runs/12");
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(run)) };
  };
  const make = () =>
    makeOutsideWaits({
      file: NodePath.join(dir, "waits.json"),
      read,
      repositories: async () => own,
    });
  return { dir, run, make };
}

NodeTest.test(
  "a chat that only waits for GitHub gives its box back and is woken at the end",
  async () => {
    const { dir, run, make } = world();
    await Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      const manager = yield* InstaBoxThreadManager;
      const waits = make();
      const asked = yield* Queue.unbounded();
      const outside = Layer.mergeAll(
        Layer.succeed(InstaBoxThreadManager, {
          ...manager,
          getThreadRecord: () => Effect.succeed({ machineId: "m1" }),
          // Another chat waits for a box.
          wanted: Effect.void,
        }),
        Layer.succeed(OutsideWaits, {
          ...waits,
          hold: (input) => Effect.tap(waits.hold(input), (taken) => Queue.offer(asked, taken)),
        }),
      );
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* FakeAgent.createThread();
        yield* FakeAgent.send("Ship it");
        const first = yield* agent.next;
        const id = first.input.providerThread.providerSessionId;
        agent.left.waits = [
          { command: "gh run watch 12", startedAt: 0 },
          { command: "bun dev", startedAt: 0 },
        ];
        yield* first.complete;
        NodeAssert.equal(yield* Queue.take(asked), false);
        NodeAssert.ok(yield* sessions.isLive(id), "one that still runs something keeps its box");

        yield* FakeAgent.send("Stop the server");
        const second = yield* agent.next;
        agent.left.waits = [{ command: "gh run watch 12", startedAt: 0 }];
        yield* second.complete;
        NodeAssert.equal(yield* Queue.take(asked), true);
        yield* agent.ended;
        yield* wakeEnded;
        Object.assign(run, { status: "completed", conclusion: "failure" });
        agent.left.waits = [];
        yield* wakeEnded;
        const third = yield* agent.next;
        NodeAssert.match(third.input.message.text, /me\/mine\/actions\/runs\/12 ended: failure/);
        NodeAssert.equal(third.input.resume ?? true, true);
        yield* third.complete;
        yield* wakeEnded;
        yield* FakeAgent.until("three runs, not four", ({ runs }) => runs.length === 3);
      }).pipe(Effect.provide(FakeAgent.layer(agent.registry).pipe(Layer.provideMerge(outside))));
    }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(dir, { recursive: true });
  },
);

NodeTest.test(
  "a chat that waits for one it delegated to holds no box, nor does that one once it is done",
  async () => {
    await Effect.gen(function* () {
      const agent = yield* FakeAgent.makeWith({ perThread: true });
      const manager = yield* InstaBoxThreadManager;
      const inBoxes = Layer.succeed(InstaBoxThreadManager, {
        ...manager,
        getThreadRecord: () => Effect.succeed({ machineId: "m1" }),
        wanted: Effect.void,
      });
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* FakeAgent.createThread();
        yield* FakeAgent.send("Have it published");
        const parent = yield* agent.next;
        const { runs } = yield* orchestrator.getThreadProjection(FakeAgent.threadId);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:delegate"),
          parentThreadId: FakeAgent.threadId,
          parentRunId: runs[0].id,
          parentNodeId: runs[0].rootNodeId,
          task: "Publish it",
          completionWake: "always",
          modelSelection: runs[0].modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = yield* agent.next;
        NodeAssert.notEqual(child.input.threadId, FakeAgent.threadId);
        const live = (turn) => sessions.isLive(turn.input.providerThread.providerSessionId);
        yield* parent.complete;
        yield* agent.ended;
        NodeAssert.deepEqual([yield* live(parent), yield* live(child)], [false, true]);

        // The parent stands in the line for a box, maybe the very one its finished child is in.
        yield* agent.room.close;
        yield* child.complete;
        yield* agent.ended;
        NodeAssert.equal(yield* live(child), false);
        yield* agent.room.open;
        const woken = yield* agent.next;
        NodeAssert.equal(woken.input.threadId, FakeAgent.threadId);
        NodeAssert.match(woken.input.message.text, /Delegated task .*\[completed\]/s);
        yield* woken.complete;
      }).pipe(Effect.provide(FakeAgent.layer(agent.registry).pipe(Layer.provideMerge(inBoxes))));
    }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.runPromise);
  },
);

NodeTest.test(
  "a wait outlives a restart of T3, and one it cannot take stays with the chat",
  async () => {
    const { dir, run, make } = world();
    const hold = (waits, command) =>
      Effect.runPromise(waits.hold({ threadId: "one", folder: dir, waits: [command] }));
    const watch = (command) => ({ command, startedAt: 0 });
    NodeAssert.equal(await hold(make(), watch("gh run watch 12")), true);
    const later = make();
    NodeAssert.deepEqual(await Effect.runPromise(later.ended), []);
    run.status = "completed";
    run.conclusion = "success";
    const [told] = await Effect.runPromise(later.ended);
    NodeAssert.match(told.text, /runs\/12 ended: success/);
    await Effect.runPromise(later.forget("one"));
    NodeAssert.deepEqual(await Effect.runPromise(make().ended), []);

    for (const command of [
      "gh run watch 12", // Over by now, so the command ends by itself.
      "gh run watch 12 -R someone/else",
      "gh run watch $id",
      "bun test",
    ]) {
      NodeAssert.equal(await hold(later, watch(command)), false, command);
    }
    NodeAssert.equal(await hold(later, { until: 1, prompt: "look" }), false);
    NodeAssert.equal(await hold(later, { until: 4_102_444_800_000, prompt: "look" }), true);
    NodeFS.rmSync(dir, { recursive: true });
  },
);
