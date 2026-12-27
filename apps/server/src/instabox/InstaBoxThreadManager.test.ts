// oxlint-disable effecttsgo/node-builtin-import -- uses temp dirs and node:test for fast offline checks.
// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

import { spentSince } from "./BoxBudget.ts";
import type { BoxLaunch } from "./BoxConnection.ts";
import {
  type InstaBoxClient,
  type InstaBoxMachine,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";
import { makeInstaBoxThreadManager, type ThreadBox } from "./InstaBoxThreadManager.ts";

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ibx-"));

NodeTest.it("reads the API key from the environment, then from its file", () => {
  const home = tempDir();
  NodeFS.mkdirSync(NodePath.join(home, ".secrets"));
  NodeFS.writeFileSync(NodePath.join(home, ".secrets/instabox-api-key.txt"), "ibk_file\n");
  NodeAssert.equal(loadInstaBoxApiKey({ INSTABOX_API_KEY: " ibk_env " }, home), "ibk_env");
  NodeAssert.equal(loadInstaBoxApiKey({}, home), "ibk_file");
  NodeAssert.equal(loadInstaBoxApiKey({}, NodePath.join(home, "none")), null);
  NodeFS.rmSync(home, { recursive: true });
});

NodeTest.it("uses the newest ready image and fails without one", async () => {
  const clientFor = (snapshots: ReadonlyArray<object>) =>
    makeInstaBoxClient({
      apiKey: "ibk_test",
      fetchImpl: async () => new Response(JSON.stringify({ snapshots })),
    });
  const image = (name: string, createdAt: string, status = "ready") => ({
    id: `id-${name}`,
    name,
    createdAt,
    status,
  });
  const found = await Effect.runPromise(
    clientFor([
      image("t3os-base", "2026-12-30"),
      image("t3os-base-1", "2026-12-01"),
      image("t3os-base-2", "2026-12-02"),
      image("t3os-base-3", "2026-12-03", "creating"),
    ]).resolveBaseImage(),
  );
  NodeAssert.equal(found.snapshotName, "t3os-base-2");
  await NodeAssert.rejects(
    Effect.runPromise(clientFor([image("t3os-base", "2026-12-30")]).resolveBaseImage()),
    /box-snapshot/,
  );
});

/** A fake InstaBox account and connection that write down what happens, in order. */
function fakeBoxes() {
  const calls: Array<string> = [];
  const machines = new Map<string, InstaBoxMachine>();
  const state = { failSaves: false, costUsd: 0, diskGiB: 0 };
  const set = (id: string, machineState: string) =>
    Effect.sync(() => {
      calls.push(`${machineState} ${id}`);
      const machine = { id, name: id, state: machineState };
      machines.set(id, machine);
      return machine;
    });
  const client: InstaBoxClient = {
    usage: () =>
      Effect.sync(() => ({
        costUsd: state.costUsd,
        includedUsd: 5,
        countedUntil: Number.MAX_SAFE_INTEGER,
        allocatedDiskGiB: state.diskGiB + machines.size * 20,
        includedDiskGiB: 200,
        startsLeftShare: 1,
      })),
    resolveBaseImage: () => Effect.succeed({ snapshotId: "sn", snapshotName: "t3os-base-1" }),
    createMachine: ({ onAccepted }) =>
      Effect.suspend(() => {
        const id = `m${machines.size + 1}`;
        onAccepted?.(id);
        return set(id, "running");
      }),
    getMachine: (id) => Effect.sync(() => machines.get(id) ?? null),
    resumeMachine: (id) => set(id, "running"),
    suspendMachine: (id) => Effect.asVoid(set(id, "suspended")),
    deleteMachine: (id) =>
      Effect.sync(() => {
        calls.push(`deleted ${id}`);
        machines.delete(id);
      }),
    createSshToken: () => Effect.die(new Error("the fake connection needs no token")),
    exec: () => Effect.die(new Error("the fake connection runs nothing")),
  };
  const connect = () =>
    Effect.sync((): ThreadBox => {
      const units = new Map<string, BoxLaunch>();
      const save = async () => {
        if (state.failSaves) throw new Error("disk full");
        calls.push("saved");
        return [];
      };
      return {
        alive: true,
        timings: {},
        units,
        folders: new Set<string>(),
        claim: () => {},
        save,
        saveAll: save,
        forward: async (port) => void calls.push(`port ${port}`),
        launch: (launch) => {
          units.set(launch.unit, launch);
          return { command: "ssh", args: [launch.cwd, launch.command] };
        },
        close: () => void calls.push("closed"),
        sync: {
          reap: async () => {
            calls.push("reaped");
            return { left: 0 };
          },
          left: async () => ({ left: 0 }),
        },
      };
    });
  return { calls, machines, state, client, connect };
}

const launch = { threadId: "one", name: "claude", args: ["-p"], cwd: "/w", env: {} } as const;

NodeTest.it(
  "keeps a box awake after a turn, and deletes it only once its work is saved",
  async () => {
    const stateDir = tempDir();
    const { calls, machines, state, client, connect } = fakeBoxes();
    const options = {
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    };
    await Effect.gen(function* () {
      const manager = yield* makeInstaBoxThreadManager(options);
      const first = yield* manager.wrapCommand({ ...launch, command: "claude", listenPort: 9 });
      NodeAssert.deepEqual(first.args, ["/w", "claude", "-p"]);
      yield* manager.releaseUnit(first.unit!);
      NodeAssert.deepEqual(calls.splice(0), ["running m1", "saved", "port 9", "reaped", "saved"]);
      const next = yield* manager.wrapCommand({ ...launch, command: "claude" });
      NodeAssert.deepEqual(calls.splice(0), ["saved"], "a follow-up starts nothing");
      yield* manager.releaseUnit(next.unit!);
    }).pipe(Effect.scoped, Effect.runPromise);

    await Effect.runPromise(client.suspendMachine("m1"));
    calls.length = 0;
    await Effect.gen(function* () {
      // A new server finds the box from its record.
      const manager = yield* makeInstaBoxThreadManager(options);
      yield* manager.wrapCommand({ ...launch, command: "claude" });
      NodeAssert.deepEqual(calls.splice(0), ["running m1", "saved"]);
      state.failSaves = true;
      yield* manager.retire("one", "deleted");
      NodeAssert.ok(machines.has("m1"), "unsaved work keeps its box");
      state.failSaves = false;
      calls.length = 0;
      yield* manager.retire("one", "deleted");
      NodeAssert.deepEqual(calls, ["reaped", "saved", "closed", "deleted m1"]);
      NodeAssert.equal(yield* manager.getThreadRecord("one"), undefined);
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  },
);

NodeTest.it("passes over a waiting box that no longer exists", async () => {
  const stateDir = tempDir();
  const waiting = { machineId: "gone", machineName: "t3-gone", image: "base-1", ready: true };
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: {}, pool: [waiting] }),
  );
  const { machines, client, connect } = fakeBoxes();
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    yield* manager.wrapCommand({ ...launch, command: "claude" });
    NodeAssert.deepEqual([...machines.keys()], ["m1"]);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("starts nothing past the included credit, and makes room on a full disk", async () => {
  const stateDir = tempDir();
  const { calls, machines, state, client, connect } = fakeBoxes();
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    state.costUsd = 4.9;
    const refused = yield* Effect.flip(manager.wrapCommand({ ...launch, command: "claude" }));
    NodeAssert.match(refused.message, /credit is used up/);
    NodeAssert.equal(machines.size, 0);
  }).pipe(Effect.scoped, Effect.runPromise);

  state.costUsd = 0;
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const busy = yield* manager.wrapCommand({ ...launch, command: "claude" });
    const done = yield* manager.wrapCommand({ ...launch, threadId: "two", command: "claude" });
    yield* manager.releaseUnit(done.unit!);
    state.diskGiB = 160;
    yield* manager.wrapCommand({ ...launch, threadId: "three", command: "claude" });
    NodeAssert.deepEqual(
      calls.filter((call) => call.startsWith("deleted")),
      ["deleted m2"],
    );
    NodeAssert.equal((yield* manager.getThreadRecord("two"))?.machineId, undefined);
    yield* manager.releaseUnit(busy.unit!);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });

  const run = { machineId: "m", from: 0, to: 3 * 3_600_000 };
  NodeAssert.equal(spentSince([run], 3_600_000, 9e9).toFixed(3), "0.068");
});

NodeTest.it("fails instead of running on the server, and honours the local setting", async () => {
  const stateDir = tempDir();
  const { machines, state, client, connect } = fakeBoxes();
  state.failSaves = true;
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const error = yield* Effect.flip(manager.wrapCommand({ ...launch, command: "claude" }));
    NodeAssert.match(error.message, /disk full/);
    NodeAssert.equal(machines.get("m1")?.state, "suspended");
    yield* manager.setExecutionHost("two", "local");
    NodeAssert.equal(yield* manager.shouldUseInstaBox("two", {}), false);
    NodeAssert.equal(yield* manager.shouldUseInstaBox("three", {}), true);
    NodeAssert.equal(yield* manager.shouldUseInstaBox("one", { T3CODE_INSTABOX: "0" }), false);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});
