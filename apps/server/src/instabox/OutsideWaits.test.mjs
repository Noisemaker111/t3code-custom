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
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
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
      const inBoxes = Layer.mergeAll(
        Layer.succeed(InstaBoxThreadManager, {
          ...manager,
          getThreadRecord: () => Effect.succeed({ machineId: "m1" }),
          wanted: Effect.void,
        }),
        ThreadViewers.layer,
      );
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

NodeTest.test(
  "watchRun and watchWorkflow wake threads asynchronously and keep remaining watches alive",
  async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wf-waits-"));
    const dispatchedAt = 4_102_444_800_000;
    const runs = {
      101: { id: 101, status: "in_progress", conclusion: null },
      102: { id: 102, status: "completed", conclusion: "success" },
      201: {
        id: 201,
        status: "in_progress",
        conclusion: null,
        head_branch: "main",
        created_at: new Date(dispatchedAt + 1000).toISOString(),
      },
    };
    const workflowRuns = { "atm10.yml": [] };
    const read = async (path) => {
      const runMatch = /^\/repos\/me\/mine\/actions\/runs\/(\d+)$/.exec(path);
      if (runMatch) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify(runs[runMatch[1]])),
        };
      }
      const wfMatch =
        /^\/repos\/me\/mine\/actions\/workflows\/([^/]+)\/runs\?event=workflow_dispatch/.exec(path);
      if (wfMatch) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ workflow_runs: workflowRuns[wfMatch[1]] ?? [] })),
        };
      }
      return { status: 404, headers: {}, body: Buffer.from("{}") };
    };
    const waits = makeOutsideWaits({
      file: NodePath.join(dir, "waits.json"),
      read,
      repositories: async () => own,
    });

    // Already completed run returns immediately without persisting.
    const done = await Effect.runPromise(
      waits.watchRun({ threadId: "t1", repository: "me/mine", runId: "102" }),
    );
    NodeAssert.equal(done.state, "completed");
    NodeAssert.equal(done.conclusion, "success");

    // In-progress run and dispatched workflow are both watched concurrently.
    const w1 = await Effect.runPromise(
      waits.watchRun({ threadId: "t1", repository: "me/mine", runId: "101" }),
    );
    NodeAssert.equal(w1.state, "watching");
    const w2 = await Effect.runPromise(
      waits.watchWorkflow({
        threadId: "t1",
        repository: "me/mine",
        workflow: "atm10.yml",
        ref: "main",
        dispatchedAt,
      }),
    );
    NodeAssert.equal(w2.state, "watching");
    NodeAssert.deepEqual(await Effect.runPromise(waits.ended), []);

    // GitHub creates run 201 for atm10.yml; run 101 finishes first.
    workflowRuns["atm10.yml"] = [runs[201]];
    runs[101].status = "completed";
    runs[101].conclusion = "success";
    const firstWake = await Effect.runPromise(waits.ended);
    NodeAssert.equal(firstWake.length, 1);
    NodeAssert.match(firstWake[0].text, /actions\/runs\/101 ended: success/);
    NodeAssert.match(firstWake[0].text, /Still watching:.*actions\/runs\/201/);
    NodeAssert.doesNotMatch(firstWake[0].text, /command that waited was stopped/);

    // Acknowledging the first wake keeps run 201 watched!
    await Effect.runPromise(waits.acknowledge("t1", firstWake[0].id));
    NodeAssert.deepEqual(await Effect.runPromise(waits.ended), []);

    // Now run 201 finishes and wakes the thread too.
    runs[201].status = "completed";
    runs[201].conclusion = "failure";
    const secondWake = await Effect.runPromise(waits.ended);
    NodeAssert.equal(secondWake.length, 1);
    NodeAssert.match(secondWake[0].text, /actions\/runs\/201 \(atm10\.yml\) ended: failure/);
    await Effect.runPromise(waits.acknowledge("t1", secondWake[0].id));
    NodeAssert.deepEqual(await Effect.runPromise(waits.ended), []);

    NodeFS.rmSync(dir, { recursive: true });
  },
);

NodeTest.test(
  "OutsideWaits ends permanent 404 watches, enforces workflow appear timeout on errors, validates slugs, and prunes archived threads",
  async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-waits-errors-"));
    let status = 200;
    const read = async () => ({ status, headers: {}, body: Buffer.from("{}") });
    const waits = makeOutsideWaits({
      file: NodePath.join(dir, "waits.json"),
      read,
      repositories: async () => own,
    });

    // Invalid slugs are rejected or ignored without polling forever.
    await NodeAssert.rejects(() =>
      Effect.runPromise(
        waits.watchRun({ threadId: "bad", repository: "me/../other", runId: "12" }),
      ),
    );
    await NodeAssert.rejects(() =>
      Effect.runPromise(waits.watchRun({ threadId: "bad", repository: "me/mine", runId: "abc" })),
    );
    await Effect.runPromise(
      waits.watchWorkflow({
        threadId: "bad",
        repository: "me/mine",
        workflow: "../secret.yml",
        dispatchedAt: Date.now() - 10 * 60_000,
      }),
    );

    // Permanent 404 ends a run watch instead of returning null forever.
    status = 200;
    const watch404 = await Effect.runPromise(
      waits.watchRun({ threadId: "t404", repository: "me/mine", runId: "999" }),
    );
    NodeAssert.equal(watch404.state, "watching");
    status = 404;
    const [ended404] = await Effect.runPromise(waits.ended);
    NodeAssert.equal(ended404.threadId, "t404");
    NodeAssert.match(ended404.text, /GitHub answered 404/);
    await Effect.runPromise(waits.acknowledge("t404", ended404.id));

    // Workflow watch past WORKFLOW_APPEAR_TIMEOUT_MS expires even during transient 500 errors.
    status = 500;
    await Effect.runPromise(
      waits.watchWorkflow({
        threadId: "t500",
        repository: "me/mine",
        workflow: "deploy.yml",
        dispatchedAt: Date.now() - 10 * 60_000,
      }),
    );
    const [expired] = await Effect.runPromise(waits.ended);
    NodeAssert.equal(expired.threadId, "t500");
    NodeAssert.match(expired.text, /no run appeared for workflow deploy\.yml/);

    // Prune drops watches for archived/deleted threads.
    const removed = await Effect.runPromise(waits.prune((id) => Effect.succeed(id === "t500")));
    NodeAssert.equal(removed, 1);
    NodeAssert.deepEqual(await Effect.runPromise(waits.ended), []);

    NodeFS.rmSync(dir, { recursive: true });
  },
);

NodeTest.test(
  "a thread someone is actively viewing keeps its harness warm even while another chat waits for a box",
  async () => {
    await Effect.gen(function* () {
      const agent = yield* FakeAgent.make;
      const manager = yield* InstaBoxThreadManager;
      const wantedChecked = yield* Queue.unbounded();
      const inBoxes = Layer.mergeAll(
        Layer.succeed(InstaBoxThreadManager, {
          ...manager,
          getThreadRecord: () => Effect.succeed({ machineId: "m1" }),
          wanted: Queue.offer(wantedChecked, undefined).pipe(Effect.asVoid),
        }),
        ThreadViewers.layer,
      );
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        yield* FakeAgent.createThread();
        // Hold a viewer open on this thread while another chat waits for a box.
        yield* viewers.view(FakeAgent.threadId);
        yield* FakeAgent.send("Keep me warm");
        const first = yield* agent.next;
        const id = first.input.providerThread.providerSessionId;
        yield* first.complete;
        // Wait for boxWanted to wake and check twice past NEXT_TURN_WITHIN without tearing down.
        yield* Queue.take(wantedChecked);
        yield* Queue.take(wantedChecked);
        NodeAssert.equal(
          yield* sessions.isLive(id),
          true,
          "viewed thread harness must stay warm while boxes.wanted is open",
        );
      }).pipe(Effect.provide(FakeAgent.layer(agent.registry).pipe(Layer.provideMerge(inBoxes))));
    }).pipe(Effect.timeout("40 seconds"), Effect.scoped, Effect.runPromise);
  },
);
