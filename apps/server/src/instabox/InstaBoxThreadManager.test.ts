// oxlint-disable effecttsgo/node-builtin-import -- uses temp dirs and node:test for fast offline checks.
// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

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
  const state = { failSaves: false };
  const set = (id: string, machineState: string) =>
    Effect.sync(() => {
      calls.push(`${machineState} ${id}`);
      const machine = { id, name: id, state: machineState };
      machines.set(id, machine);
      return machine;
    });
  const client: InstaBoxClient = {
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
        },
      };
    });
  return { calls, machines, state, client, connect };
}

const launch = { threadId: "one", name: "claude", args: ["-p"], cwd: "/w", env: {} } as const;

NodeTest.it(
  "saves before it pauses, resumes the same box, and deletes only saved work",
  async () => {
    const stateDir = tempDir();
    const { calls, machines, state, client, connect } = fakeBoxes();
    const start = makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      keepSpare: false,
    });
    await Effect.gen(function* () {
      const manager = yield* start;
      const first = yield* manager.wrapCommand({ ...launch, command: "claude", listenPort: 9 });
      NodeAssert.deepEqual(first.args, ["/w", "claude", "-p"]);
      yield* manager.releaseUnit(first.unit!);
      NodeAssert.deepEqual(calls.splice(0), [
        "running m1",
        "saved",
        "port 9",
        "reaped",
        "saved",
        "closed",
        "suspended m1",
      ]);
    }).pipe(Effect.scoped, Effect.runPromise);

    await Effect.gen(function* () {
      // A new server finds the box from its record.
      const manager = yield* start;
      const second = yield* manager.wrapCommand({ ...launch, command: "claude" });
      NodeAssert.equal(calls.splice(0)[0], "running m1");
      state.failSaves = true;
      yield* manager.releaseUnit(second.unit!);
      NodeAssert.equal(machines.get("m1")?.state, "suspended");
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
      keepSpare: false,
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
