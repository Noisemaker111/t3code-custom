// oxlint-disable effecttsgo/node-builtin-import -- uses temp dirs and node:test for fast offline checks.
// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";

import { type BoxRun, makeBoxBudget, spentSince } from "./BoxBudget.ts";
import { type BoxLaunch, sentEnvironment } from "./BoxConnection.ts";
import {
  InstaBoxApiError,
  type InstaBoxClient,
  type InstaBoxExecResult,
  type InstaBoxMachine,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";
import { withOwnBoxes } from "./OwnBoxes.ts";
import type { KeptJobs } from "./BoxSync.ts";
import {
  BoxError,
  isTerminalVmState,
  makeInstaBoxThreadManager,
  type ThreadBox,
  VM_BOOT_CONCURRENCY,
} from "./InstaBoxThreadManager.ts";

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

NodeTest.it("names no login, and no whole family of variables, for a box", () => {
  // OpenCode's are made up by T3 for the one server they start.
  const madeUp = new Set(["OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"]);
  for (const agent of ["claude", "codex", "opencode", "acp", "shell", "terminal", "new-agent"]) {
    for (const name of sentEnvironment(agent)) {
      NodeAssert.match(name, /^[A-Z][A-Z0-9_]*$/, `${agent}: ${name} is not one exact name`);
      const login = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH|LOGIN|BEARER|COOKIE|HEADERS)$/;
      NodeAssert.ok(madeUp.has(name) || !login.test(name), `${agent}: ${name} looks like a login`);
    }
  }
});

/** A fake InstaBox account and connection that write down what happens, in order. */
function fakeBoxes() {
  const calls: Array<string> = [];
  const machines = new Map<string, InstaBoxMachine>();
  const state = {
    failSaves: false,
    /** The next saves that never end, as when their box is gone in the middle. */
    hangingSaves: 0,
    /** Told when such a save began, and when the box was then found silent. */
    lost: (_what: string) => {},
    /** Told when the next save begins; that save lasts until it calls what it was given. */
    hang: null as ((end: () => void) => void) | null,
    costUsd: 0,
    diskGiB: 0,
    madeSoFar: 0,
    folder: "/w",
    made: new Set<string>(),
    /** The connection is up. Off, whatever runs through it has ended. */
    connected: true,
    killsForMemory: 0,
    changed: true,
    /** Commands that outlived their agent, as the next connection finds them, and when they end. */
    kept: [] as Array<KeptJobs>,
    jobsEnd: Promise.resolve(),
    /** Told when the manager has written down how they ended. */
    jobsSeen: () => {},
  };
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
        const id = `m${(state.madeSoFar += 1)}`;
        // The account counts a box before it says so.
        return Effect.tap(set(id, "running"), () => Effect.sync(() => onAccepted?.(id)));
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
      state.connected = true;
      const units = new Map<string, BoxLaunch>(
        state.kept.map(({ unit }) => [unit, { unit, name: "kept", command: "", cwd: "", env: {} }]),
      );
      const kept = new Map(state.kept.map((one) => [one.unit, one]));
      const write = kept.set.bind(kept);
      kept.set = (unit, one) => {
        write(unit, one);
        state.jobsSeen();
        return kept;
      };
      const save = async (_folder?: string, rested = false) => {
        if (state.failSaves) throw new Error("disk full");
        if (state.hangingSaves > 0) {
          state.hangingSaves -= 1;
          state.connected = false;
          state.lost("save");
          return new Promise<never>(() => {});
        }
        if (state.hang !== null) {
          const { hang } = state;
          state.hang = null;
          await new Promise<void>(hang);
          return [];
        }
        calls.push(rested ? "looked here" : "saved");
        return [];
      };
      return {
        get alive() {
          return state.connected;
        },
        get changed() {
          return state.changed;
        },
        sshSaid: "Timeout, server not responding.",
        probe: async () => {
          if (state.connected) return state.killsForMemory;
          state.lost("silent");
          return null;
        },
        timings: {},
        units,
        kept,
        folders: new Set([state.folder]),
        chats: new Set(),
        claim: () => {},
        homeReady: Promise.resolve(),
        save,
        saveAll: save,
        takeLowSpace: () => null,
        confirmLowSpace: async (low) => low,
        openProject: async (root) => void calls.push(`opened ${root}`),
        forward: async (port) => void calls.push(`port ${port}`),
        launch: (launch) => {
          units.set(launch.unit, launch);
          return { command: "ssh", args: [launch.cwd, launch.command] };
        },
        close: () => void calls.push("closed"),
        sync: {
          reap: async (unit) => {
            calls.push("reaped");
            state.kept = state.kept.filter((one) => unit !== "*" && one.unit !== unit);
            return { left: 0 };
          },
          jobs: async (unit) => {
            await state.jobsEnd;
            const kept = state.kept.find((one) => one.unit === unit);
            return { kept: kept === undefined ? null : { ...kept, running: false } };
          },
          left: async () => ({ left: 0 }),
          made: state.made,
          sync: async (root) => {
            calls.push(`brought ${root}`);
            return { notes: [], changed: true };
          },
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

NodeTest.it(
  "commands in a box outlive a restart, and their chat is told how they ended",
  async () => {
    const stateDir = tempDir();
    const { calls, state, client, connect } = fakeBoxes();
    const options = {
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    };
    const unit = await Effect.gen(function* () {
      let stopping = false;
      const manager = yield* makeInstaBoxThreadManager({ ...options, stopping: () => stopping });
      const agent = yield* manager.wrapCommand({ ...launch, command: "claude" });
      stopping = true;
      yield* manager.releaseUnit(agent.unit!);
      NodeAssert.ok(!calls.includes("reaped"), "a stopping server ends nothing in a box");
      return agent.unit!;
    }).pipe(Effect.scoped, Effect.runPromise);

    const job = { command: "make", over: false, code: null, output: "/tmp/out", last: "" };
    state.kept = [{ unit, running: true, jobs: [job] }];
    const ended = Promise.withResolvers<void>();
    state.jobsEnd = ended.promise;
    const seen = Promise.withResolvers<void>();
    state.jobsSeen = seen.resolve;
    await Effect.gen(function* () {
      const manager = yield* makeInstaBoxThreadManager(options);
      NodeAssert.equal((yield* manager.takeKeptJobs("one"))[0]?.unit, unit);
      NodeAssert.deepEqual(yield* manager.takeKeptJobs("one"), [], "it is told once that they run");
      const next = yield* manager.wrapCommand({ ...launch, command: "claude" });
      calls.length = 0;
      yield* manager.releaseUnit(next.unit!);
      NodeAssert.deepEqual(calls.splice(0), ["reaped"], "only the new agent ends");
      NodeAssert.equal(state.kept.length, 1);
      NodeAssert.deepEqual(yield* manager.endedJobs, []);
      yield* manager.turnEnded("one");
      ended.resolve();
      yield* Effect.promise(() => seen.promise);
      const [over] = yield* manager.endedJobs;
      NodeAssert.equal(over?.threadId, "one");
      yield* manager.toldJobs("one", unit);
      NodeAssert.deepEqual(yield* manager.endedJobs, []);
      NodeAssert.deepEqual(state.kept, []);
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  },
);

NodeTest.it("tells the app which box each thread runs in as it changes", async () => {
  const stateDir = tempDir();
  const { client, connect } = fakeBoxes();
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
    const seen = yield* Queue.unbounded<object>();
    yield* manager.names.pipe(
      Stream.runForEach((boxes) => Queue.offer(seen, boxes)),
      Effect.forkScoped({ startImmediately: true }),
    );
    NodeAssert.deepEqual(yield* Queue.take(seen), { names: {}, others: "instabox" });
    yield* manager.wrapCommand({ ...launch, command: "claude" });
    NodeAssert.deepEqual(yield* Queue.take(seen), {
      names: { one: "waiting for a box" },
      others: "instabox",
      waits: { one: "box-queue:1/1" },
    });
    type Boxes = {
      names: Record<string, string | null>;
      others: string | null;
      waits?: Record<string, string>;
    };
    // Its box is made, woken and filled with the folder, then only its name stays.
    let named: Boxes | undefined;
    for (let taken = 0; taken < 20 && named === undefined; taken += 1) {
      const boxes = (yield* Queue.take(seen).pipe(Effect.timeout("3 seconds"))) as Boxes;
      if (
        boxes.waits === undefined &&
        typeof boxes.names.one === "string" &&
        boxes.names.one.startsWith("instabox-")
      )
        named = boxes;
    }
    if (named === undefined) return yield* Effect.die("no named box after its wait steps ended");
    NodeAssert.match(named.names.one!, /^instabox-[0-9a-f]{8}$/);
    yield* manager.setExecutionHost("two", "local");
    let next: Boxes | undefined;
    for (let taken = 0; taken < 20 && next === undefined; taken += 1) {
      const boxes = (yield* Queue.take(seen).pipe(Effect.timeout("3 seconds"))) as Boxes;
      if (boxes.names.two === null) next = boxes;
    }
    if (next === undefined) return yield* Effect.die("no change after the execution host changed");
    NodeAssert.deepEqual(next, {
      names: { one: named.names.one, two: null },
      others: "instabox",
    });
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it(
  "tells each waiting thread its place and each step its box takes to start",
  async () => {
    const stateDir = tempDir();
    const { client, connect } = fakeBoxes();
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
      const phases = yield* manager.waitPhase("one").pipe(
        Stream.filter((phase): phase is string => phase !== undefined),
        Stream.take(4),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const { unit } = yield* manager.wrapCommand({ ...launch, command: "claude" });
      NodeAssert.deepEqual(
        [...(yield* Fiber.join(phases).pipe(Effect.timeout("3 seconds")))],
        ["box-queue:1/1", "box-make", "box-wake", "box-sync"],
      );
      yield* manager.releaseUnit(unit!);
      NodeAssert.equal((yield* manager.getThreadRecord("one"))?.machineId, "m1");
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  },
);

NodeTest.it("tells each chat its place in line when no box is free", async () => {
  const stateDir = tempDir();
  const { state, client, connect } = fakeBoxes();
  // No room for another box: two chats wait in line, in order.
  state.diskGiB = 180;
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
    yield* manager.wrapCommand({ ...launch, threadId: "busy", command: "claude" });
    for (const threadId of ["a", "b"]) {
      yield* manager
        .wrapCommand({ ...launch, threadId, command: "claude" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
    }
    yield* manager.names.pipe(
      Stream.filter(
        (boxes) => boxes.waits?.a === "box-queue:1/2" && boxes.waits?.b === "box-queue:2/2",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("3 seconds"),
    );
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("gives a new box the checkouts the agent made in its last one, once", async () => {
  const stateDir = tempDir();
  const { calls, machines, state, client, connect } = fakeBoxes();
  NodeFS.mkdirSync(NodePath.join(stateDir, "task/.git"), { recursive: true });
  state.made.add(NodePath.join(stateDir, "task")).add(NodePath.join(stateDir, "removed-since"));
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
    const turn = Effect.gen(function* () {
      const { unit } = yield* manager.wrapCommand({ ...launch, command: "claude" });
      yield* manager.releaseUnit(unit!);
    });
    yield* turn;
    yield* turn;
    NodeAssert.ok(!calls.some((call) => call.startsWith("brought")));
    yield* manager.retire("one", "archived");
    NodeAssert.equal(machines.size, 0);
    yield* turn;
    yield* turn;
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeAssert.deepEqual(
    calls.filter((call) => call.startsWith("brought")),
    [`brought ${NodePath.join(stateDir, "task")}`],
  );
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("saves a finished run once, and waits for no other thread's box", async () => {
  const stateDir = tempDir();
  const { calls, state, client, connect } = fakeBoxes();
  const cwd = stateDir;
  state.folder = cwd;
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
    yield* manager.wrapCommand({ ...launch, cwd, command: "claude" });
    yield* manager.wrapCommand({ ...launch, cwd, threadId: "two", command: "claude" });
    const saves = (...ask: Parameters<typeof manager.saveFolder>) =>
      Effect.gen(function* () {
        calls.length = 0;
        yield* manager.saveFolder(...ask);
        return calls.splice(0);
      });
    NodeAssert.deepEqual(yield* saves(cwd, { threadId: "none" }), []);
    NodeAssert.deepEqual(yield* saves(cwd, { threadId: "one", ended: true }), ["saved"]);
    NodeAssert.deepEqual(yield* saves(cwd, { threadId: "one" }), ["looked here"]);
    NodeAssert.deepEqual(yield* saves(cwd), ["looked here", "saved"]);
    yield* manager.working("one");
    NodeAssert.deepEqual(yield* saves(cwd, { threadId: "one" }), ["saved"]);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("passes over a waiting box that no longer exists", async () => {
  const stateDir = tempDir();
  const waiting = {
    machineId: "gone",
    machineName: "t3-gone",
    image: "base-1",
    ready: true,
    project: null,
  };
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

NodeTest.it("a run being prepared wakes the box its agent then starts in", async () => {
  const stateDir = tempDir();
  const waiting = {
    machineId: "ready",
    machineName: "t3-r",
    image: "t3os-base-1",
    ready: true,
    project: null,
  };
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: {}, pool: [waiting] }),
  );
  const { calls, machines, client, connect } = fakeBoxes();
  machines.set("ready", { id: "ready", name: "ready", state: "suspended" });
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
    yield* manager.setExecutionHost("two", "local");
    yield* manager.preparing("two", "/w", false);
    yield* manager.preparing("one", "/w", false);
    yield* manager.wrapCommand({ ...launch, command: "claude" });
    NodeAssert.equal((yield* manager.getThreadRecord("one"))?.machineId, "ready");
    NodeAssert.equal((yield* manager.getThreadRecord("two"))?.machineId, undefined);
    NodeAssert.deepEqual([...machines.keys()], ["ready"]);
    NodeAssert.equal(calls.filter((call) => call === "running ready").length, 1);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("gives a thread a box of its own project or a blank one, never another's", async () => {
  const stateDir = tempDir();
  const made = (machineId: string, project?: string | null) => ({
    machineId,
    machineName: machineId,
    image: "t3os-base-1",
    ready: true,
    ...(project === undefined ? {} : { project }),
  });
  const pool = [made("older"), made("other", "/other"), made("blank", null), made("own", "/w")];
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: {}, pool }),
  );
  const { machines, client, connect } = fakeBoxes();
  for (const { machineId: id } of pool) machines.set(id, { id, name: id, state: "suspended" });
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
    const boxOf = Effect.fn(function* (threadId: string, cwd = "/w") {
      yield* manager.wrapCommand({ ...launch, threadId, cwd, command: "claude" });
      return (yield* manager.getThreadRecord(threadId))?.machineId;
    });
    NodeAssert.equal(yield* boxOf("one"), "own");
    NodeAssert.equal(yield* boxOf("two"), "blank");
    NodeAssert.equal(yield* boxOf("three"), "m1", "made for it, with two others waiting");
    NodeAssert.equal(yield* boxOf("four", "/other"), "other");
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("keeps another project's waiting box when a chat takes one", async () => {
  const stateDir = tempDir();
  const old = NodePath.join(stateDir, "old");
  const now = NodePath.join(stateDir, "now");
  for (const folder of [old, now]) NodeFS.mkdirSync(folder);
  const box = (machineId: string, project: string | null) => ({
    machineId,
    machineName: machineId,
    image: "t3os-base-1",
    ready: true,
    project,
  });
  const pool = [box("a", null), box("b", null), box("c", old)];
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: {}, pool, recentFolders: [old] }),
  );
  const { calls, machines, client, connect } = fakeBoxes();
  for (const { machineId: id } of pool) machines.set(id, { id, name: id, state: "suspended" });
  await Effect.gen(function* () {
    const refills = yield* Queue.unbounded<void>();
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: {
        ...client,
        exec: () => Effect.succeed({ exitCode: 0 } as InstaBoxExecResult),
        createMachine: (input) =>
          client.createMachine(input).pipe(Effect.tap(() => Queue.offer(refills, undefined))),
      },
      connect,
      defaultEnabled: true,
      poolSize: 3,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    for (const threadId of ["one", "two"]) {
      yield* manager.wrapCommand({ ...launch, threadId, cwd: now, command: "claude" });
      // The refill for that one is under way.
      yield* Queue.take(refills);
    }
    yield* manager.wrapCommand({ ...launch, threadId: "three", cwd: old, command: "claude" });
    NodeAssert.equal((yield* manager.getThreadRecord("three"))?.machineId, "c");
    NodeAssert.equal(calls.includes("deleted c"), false);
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
    yield* manager.turnEnded("two");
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

NodeTest.it("a spare box never takes the place of a thread's own", async () => {
  const stateDir = tempDir();
  const { calls, machines, state, client, connect } = fakeBoxes();
  const rested = {
    threadId: "rested",
    executionHost: "instabox",
    machineId: "rested",
    machineName: "rested",
    image: "t3os-base-1",
    saved: true,
    lastUsedAt: "2026-12-02",
  };
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: { rested }, pool: [] }),
  );
  machines.set("rested", { id: "rested", name: "rested", state: "suspended" });
  state.diskGiB = 180;
  // Asked again only after the first spare was turned down.
  const refused = Promise.withResolvers<void>();
  let looks = 0;
  const usage: typeof client.usage = () =>
    client.usage().pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          looks += 1;
          if (looks === 3) refused.resolve();
        }),
      ),
    );
  await Effect.gen(function* () {
    yield* makeInstaBoxThreadManager({
      stateDir,
      client: { ...client, usage },
      connect,
      defaultEnabled: true,
      poolSize: 2,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    yield* Effect.promise(() => refused.promise);
    yield* Effect.yieldNow;
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeAssert.deepEqual(calls, []);
  NodeAssert.deepEqual([...machines.keys()], ["rested"]);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("making room never deletes a waiting box that a chat has just taken", async () => {
  const stateDir = tempDir();
  const pool = ["first", "second"].map((machineId) => ({
    machineId,
    machineName: machineId,
    image: "t3os-base-1",
    ready: true,
    project: `/${machineId}`,
  }));
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: {}, pool }),
  );
  const { calls, machines, state, client, connect } = fakeBoxes();
  for (const { machineId: id } of pool) machines.set(id, { id, name: id, state: "suspended" });
  // Two boxes over: both waiting ones would have to go.
  state.diskGiB = 180;
  const deleting = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  const deleteMachine: InstaBoxClient["deleteMachine"] = (id) =>
    client.deleteMachine(id).pipe(
      Effect.tap(() => {
        if (id !== "first") return Effect.void;
        deleting.resolve();
        return Effect.promise(() => taken.promise);
      }),
    );
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: { ...client, deleteMachine },
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const needy = yield* manager
      .wrapCommand({ ...launch, threadId: "needy", cwd: "/w", command: "claude" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => deleting.promise);
    yield* manager.wrapCommand({ ...launch, threadId: "taker", cwd: "/second", command: "claude" });
    NodeAssert.equal((yield* manager.getThreadRecord("taker"))?.machineId, "second");
    state.diskGiB = 0;
    taken.resolve();
    yield* Fiber.join(needy);
    NodeAssert.ok(machines.has("second"), "the box an agent works in was deleted");
    NodeAssert.ok(!calls.includes("deleted second"));
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("making room passes over a chat that is still being given its box", async () => {
  const stateDir = tempDir();
  const { machines, state, client, connect } = fakeBoxes();
  const reached = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  let connections = 0;
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect: () => {
        if ((connections += 1) > 1) return connect();
        reached.resolve();
        return Effect.flatMap(
          Effect.promise(() => answered.promise),
          connect,
        );
      },
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const slow = yield* manager
      .wrapCommand({ ...launch, threadId: "slow", command: "claude" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => reached.promise);
    const done = yield* manager.wrapCommand({ ...launch, threadId: "done", command: "claude" });
    yield* manager.turnEnded("done");
    yield* manager.releaseUnit(done.unit!);
    state.diskGiB = 160;
    // Before the slow one is answered: waiting for it here would be for good if it waited for room too.
    yield* manager.wrapCommand({ ...launch, threadId: "needy", command: "claude" });
    NodeAssert.equal((yield* manager.getThreadRecord("done"))?.machineId, undefined);
    NodeAssert.ok(machines.has("m1"), "the box a chat was being given was deleted");
    answered.resolve();
    yield* Fiber.join(slow);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("tells an agent whose box was lost from one that ended by itself", async () => {
  const stateDir = tempDir();
  const { calls, state, client, connect } = fakeBoxes();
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
    const start = () => manager.wrapCommand({ ...launch, command: "claude" });
    const own = yield* start();
    NodeAssert.equal(yield* manager.lostAgent("one", "exited with code 1"), undefined);
    yield* manager.releaseUnit(own.unit!);

    // Either may be first to notice: the run's end, or the release of its process.
    for (const releasedFirst of [true, false]) {
      const cut = yield* start();
      calls.length = 0;
      state.connected = false;
      if (releasedFirst) yield* manager.releaseUnit(cut.unit!);
      NodeAssert.match((yield* manager.lostAgent("one", "")) ?? "", /connection .* was lost/);
      if (!releasedFirst) yield* manager.releaseUnit(cut.unit!);
      NodeAssert.deepEqual(calls, [], "the box stays as it is for the agent that continues");
      const next = yield* start();
      NodeAssert.deepEqual(calls.splice(0), ["closed", "saved"], "it reconnects to the same box");
      NodeAssert.equal(yield* manager.lostAgent("one", "exited with code 1"), undefined);
      yield* manager.releaseUnit(next.unit!);
    }

    const ended = yield* start();
    const cutOff = (detail: string) => manager.lostAgent("one", detail);
    NodeAssert.match((yield* cutOff("exited with code 255")) ?? "", /connection .* was lost/);
    yield* manager.releaseUnit(ended.unit!);
    for (const [step, detail] of [
      ["connecting", "Connection timed out during banner exchange"],
      ["starting", "it did not start in three minutes"],
    ] as const) {
      const { message } = new BoxError({ step, detail });
      NodeAssert.match((yield* cutOff(message)) ?? "", /could not be reached/);
    }
    const { message } = new BoxError({ step: "starting", detail: "the credit is used up" });
    NodeAssert.equal(yield* cutOff(message), undefined);

    yield* start();
    state.killsForMemory = 1;
    NodeAssert.match((yield* manager.lostAgent("one", "exited with code 255")) ?? "", /memory/);
    NodeAssert.equal(yield* manager.lostAgent("one", "exited with code 1"), undefined);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it(
  "a start whose box stops answering begins again within a minute",
  { timeout: 10_000 },
  async () => {
    const stateDir = tempDir();
    const { calls, state, client, connect } = fakeBoxes();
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
      const seen = yield* Queue.unbounded<string>();
      state.lost = (what) => void Queue.offerUnsafe(seen, what);
      state.hangingSaves = 1;
      const started = yield* manager
        .wrapCommand({ ...launch, command: "claude" })
        .pipe(Effect.forkChild);
      yield* Queue.take(seen);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(seen);
      yield* TestClock.adjust("10 seconds");
      NodeAssert.deepEqual((yield* Fiber.join(started)).args, ["/w", "claude", "-p"]);
      NodeAssert.ok(calls.includes("saved"));
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  },
);

NodeTest.it("a working box is saved on the clock only when something in it changed", async () => {
  const stateDir = tempDir();
  const { calls, state, client, connect } = fakeBoxes();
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
    const saves = Effect.gen(function* () {
      calls.length = 0;
      yield* TestClock.adjust("31 seconds");
      return calls.filter((call) => call === "saved").length;
    });
    NodeAssert.equal(yield* saves, 1);
    state.changed = false;
    NodeAssert.equal(yield* saves, 0);
    state.changed = true;
    NodeAssert.equal(yield* saves, 1);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

/** A pool of `poolSize` whose boxes are only accepted, and get no further, until `finish`. */
const heldPool = (poolSize: number, fails: boolean) => {
  const fake = fakeBoxes();
  const stateDir = tempDir();
  const accepted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let held = 0;
  const createMachine: InstaBoxClient["createMachine"] = (input) =>
    Effect.gen(function* () {
      const machine = yield* fake.client.createMachine(input);
      held += 1;
      if (held > poolSize) return machine;
      fake.machines.set(machine.id, { ...machine, state: "starting" });
      accepted.resolve();
      yield* Effect.promise(() => finish.promise);
      if (fails) yield* fake.client.deleteMachine(machine.id);
      else fake.machines.set(machine.id, machine);
      return fails ? yield* Effect.die(new Error("it did not start")) : machine;
    }).pipe(
      Effect.catchDefect((cause) =>
        Effect.fail(
          new InstaBoxApiError({
            status: 500,
            method: "POST",
            path: "/machines",
            detail: String(cause),
          }),
        ),
      ),
    );
  const manager = makeInstaBoxThreadManager({
    stateDir,
    client: {
      ...fake.client,
      createMachine,
      exec: () => Effect.succeed({ exitCode: 0 } as InstaBoxExecResult),
    },
    connect: fake.connect,
    defaultEnabled: true,
    poolSize,
    lingerSeconds: 180,
    extraUsd: 0,
  });
  return { ...fake, stateDir, accepted, finish, manager };
};

for (const fails of [false, true]) {
  NodeTest.it(
    fails
      ? "a chat waiting for a box that then fails gets another"
      : "a chat that finds no box ready takes the one being made",
    async () => {
      const { stateDir, accepted, finish, manager } = heldPool(1, fails);
      await Effect.gen(function* () {
        const boxes = yield* manager;
        yield* Effect.promise(() => accepted.promise);
        const chat = yield* boxes
          .wrapCommand({ ...launch, command: "claude" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        finish.resolve();
        yield* Fiber.join(chat);
        const machineId = (yield* boxes.getThreadRecord("one"))?.machineId;
        NodeAssert.equal(machineId === "m1", !fails);
        NodeAssert.ok(machineId !== undefined);
      }).pipe(Effect.scoped, Effect.runPromise);
      NodeFS.rmSync(stateDir, { recursive: true });
    },
  );
}

NodeTest.it("boxes made side by side stay within the plan's disk", async () => {
  const { stateDir, machines, state, accepted, finish, manager } = heldPool(3, false);
  state.diskGiB = 180;
  await Effect.gen(function* () {
    const boxes = yield* manager;
    yield* Effect.promise(() => accepted.promise);
    finish.resolve();
    yield* boxes.wrapCommand({ ...launch, command: "claude" });
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeAssert.deepEqual([...machines.keys()], ["m1"]);
  NodeFS.rmSync(stateDir, { recursive: true });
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

NodeTest.it(
  "every chat without a box waits in one line, shown, first come first served",
  async () => {
    const stateDir = tempDir();
    const { state, client, connect } = fakeBoxes();
    // Room for one box, and spares that want it too.
    state.diskGiB = 180;
    await Effect.gen(function* () {
      const manager = yield* makeInstaBoxThreadManager({
        stateDir,
        client: { ...client, exec: () => Effect.succeed({ exitCode: 0 } as InstaBoxExecResult) },
        connect,
        defaultEnabled: true,
        poolSize: 3,
        lingerSeconds: 180,
        extraUsd: 0,
      });
      const start = (threadId: string) =>
        manager.wrapCommand({ ...launch, threadId, command: "claude" });
      let working = { threadId: "busy", unit: (yield* start("busy")).unit! };
      const served = yield* Queue.unbounded<{ readonly threadId: string; readonly unit: string }>();
      for (const threadId of ["a", "b", "c", "d"]) {
        yield* start(threadId).pipe(
          Effect.flatMap(({ unit }) => Queue.offer(served, { threadId, unit: unit! })),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* manager.names.pipe(
          Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
          Stream.take(1),
          Stream.runDrain,
          Effect.timeout("3 seconds"),
        );
      }
      yield* manager.wanted.pipe(Effect.timeout("3 seconds"));
      for (const threadId of ["a", "b", "c", "d"]) {
        yield* manager.turnEnded(working.threadId);
        yield* manager.releaseUnit(working.unit);
        const next = yield* Queue.take(served).pipe(Effect.timeout("5 seconds"));
        NodeAssert.equal(next.threadId, threadId);
        working = next;
      }
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  },
);

/** One place, taken by `one` in the middle of its turn, and what each start after a restart got. */
const restarted = Effect.fnUntraced(function* (
  use: (input: {
    readonly start: (threadId: string) => Effect.Effect<string>;
    readonly machines: ReadonlyMap<string, unknown>;
    readonly manager: Effect.Success<ReturnType<typeof makeInstaBoxThreadManager>>;
  }) => Effect.Effect<void, Error, Scope.Scope>,
  before: (record: Record<string, unknown>) => void = () => {},
) {
  const stateDir = tempDir();
  const { machines, state, client, connect } = fakeBoxes();
  state.diskGiB = 180;
  const boot = makeInstaBoxThreadManager({
    stateDir,
    client,
    connect,
    defaultEnabled: true,
    poolSize: 0,
    lingerSeconds: 180,
    extraUsd: 0,
  });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* boot;
      const { unit } = yield* manager.wrapCommand({ ...launch, command: "claude" });
      // Somebody waits while the server stops, which ends the agent.
      yield* manager
        .wrapCommand({ ...launch, threadId: "waits", command: "claude" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* manager.wanted;
      yield* manager.releaseUnit(unit!);
      yield* Effect.sleep("100 millis");
      NodeAssert.deepEqual([...machines.keys()], ["m1"], "its box went while the server stopped");
    }),
  );
  const file = NodePath.join(stateDir, "instabox-threads.json");
  const saved = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  before(saved.threads.one);
  NodeFS.writeFileSync(file, JSON.stringify(saved));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* boot;
      const start = (threadId: string) =>
        manager.wrapCommand({ ...launch, threadId, command: "claude" }).pipe(
          Effect.andThen(manager.getThreadRecord(threadId)),
          Effect.map((record) => record?.machineId ?? "none"),
          Effect.orElseSucceed(() => "failed"),
        );
      yield* use({ start, machines, manager });
    }),
  );
  NodeFS.rmSync(stateDir, { recursive: true });
});

for (const [name, before] of [
  ["a chat cut off by a restart", () => {}],
  // The first restart onto this version finds records that do not say it.
  ["one from before turns were written down", (record) => void delete record.midTurn],
] as const satisfies ReadonlyArray<readonly [string, (record: Record<string, unknown>) => void]>) {
  NodeTest.it(`${name} keeps its box, though another asks first`, () =>
    restarted(
      Effect.fnUntraced(function* ({ start, manager }) {
        const first = yield* start("waits").pipe(Effect.forkScoped({ startImmediately: true }));
        yield* manager.wanted.pipe(Effect.timeout("3 seconds"));
        NodeAssert.equal(yield* start("one").pipe(Effect.timeout("3 seconds")), "m1");
        NodeAssert.equal(first.pollUnsafe(), undefined, "the other still waits");
      }),
      before,
    ).pipe(Effect.runPromise),
  );
}

NodeTest.it("a chat keeps the box it was given until its agent starts", async () => {
  const stateDir = tempDir();
  const { machines, state, client, connect } = fakeBoxes();
  state.diskGiB = 180;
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
    yield* manager.preparing("one", "/w", false);
    yield* manager.names.pipe(
      Stream.filter(({ names }) => names["one"]?.startsWith("instabox-") === true),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("3 seconds"),
    );
    yield* manager
      .wrapCommand({ ...launch, threadId: "two", command: "claude" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* manager.wanted.pipe(Effect.timeout("3 seconds"));
    yield* manager.wrapCommand({ ...launch, command: "claude" }).pipe(Effect.timeout("3 seconds"));
    NodeAssert.deepEqual([...machines.keys()], ["m1"]);
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("a chat keeps a box that InstaBox does not find at first", async () => {
  const stateDir = tempDir();
  const { calls, machines, state, client, connect } = fakeBoxes();
  // No room for a second box, so one that lost its own would wait for good.
  state.diskGiB = 180;
  let hidden = 0;
  const getMachine: InstaBoxClient["getMachine"] = (id) =>
    Effect.suspend(() => ((hidden -= 1) >= 0 ? Effect.succeed(null) : client.getMachine(id)));
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: { ...client, getMachine },
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const start = manager.wrapCommand({ ...launch, command: "claude" });
    yield* manager.releaseUnit((yield* start).unit!);
    state.connected = false;
    hidden = 2;
    const again = yield* start.pipe(Effect.forkDetach({ startImmediately: true }));
    const { unit } = yield* Fiber.join(again).pipe(Effect.timeout("5 seconds"));
    NodeAssert.deepEqual([...machines.keys()], ["m1"], "it is the box it had");
    yield* manager.releaseUnit(unit!);

    // One that is really gone is let go of, and the chat gets another.
    state.connected = false;
    machines.delete("m1");
    calls.length = 0;
    const next = yield* start.pipe(Effect.forkDetach({ startImmediately: true }));
    yield* Fiber.join(next).pipe(Effect.timeout("8 seconds"));
    NodeAssert.deepEqual([...machines.keys()], ["m2"]);
    NodeAssert.ok(calls.includes("deleted m1"), "it costs nothing should it turn up");
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("a chat whose new box comes to nothing keeps its place in the line", async () => {
  const stateDir = tempDir();
  const { calls, state, client, connect } = fakeBoxes();
  state.diskGiB = 180;
  let broken = 1;
  const createMachine: InstaBoxClient["createMachine"] = (input) =>
    Effect.gen(function* () {
      const machine = yield* client.createMachine(input);
      if (input.onAccepted === undefined || machine.id === "m1" || (broken -= 1) < 0)
        return machine;
      return yield* new InstaBoxApiError({
        status: 500,
        method: "POST",
        path: "/machines",
        detail: "it did not start",
      });
    });
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: { ...client, createMachine },
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const start = (threadId: string) =>
      manager.wrapCommand({ ...launch, threadId, command: "claude" });
    const busy = (yield* start("busy")).unit!;
    const served = yield* Queue.unbounded<string>();
    for (const threadId of ["a", "b"]) {
      yield* start(threadId).pipe(
        Effect.matchEffect({
          onSuccess: () => Queue.offer(served, threadId),
          onFailure: (error) => Queue.offer(served, `${threadId} failed: ${error.message}`),
        }),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* manager.names.pipe(
        Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("3 seconds"),
      );
    }
    yield* manager.turnEnded("busy");
    yield* manager.releaseUnit(busy);
    NodeAssert.equal(yield* Queue.take(served).pipe(Effect.timeout("5 seconds")), "a");
    NodeAssert.ok(calls.includes("deleted m2"), "the box that came to nothing takes no room");
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

for (const cut of ["stopped", "cut off by a restart"]) {
  NodeTest.it(`a chat ${cut} in the line says it waits, and has its place when it returns`, () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const { state, client, connect } = fakeBoxes();
      state.diskGiB = 180;
      const boot = makeInstaBoxThreadManager({
        stateDir,
        client,
        connect,
        defaultEnabled: true,
        poolSize: 0,
        lingerSeconds: 180,
        extraUsd: 0,
      });
      const served = yield* Queue.unbounded<string>();
      type Manager = Effect.Success<typeof boot>;
      const join = Effect.fnUntraced(function* (manager: Manager, threadId: string, at: number) {
        const start = yield* manager
          .wrapCommand({ ...launch, threadId, command: "claude" })
          .pipe(
            Effect.andThen(Queue.offer(served, threadId)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* manager.names.pipe(
          Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
          Stream.take(1),
          Stream.runDrain,
          Effect.timeout("3 seconds"),
        );
        const said = `a free box, number ${at} of 2 in the line, 0 min so far`;
        if (at > 0) NodeAssert.equal(yield* manager.waitsFor(threadId), said);
        // The next one joins at a later time.
        yield* Effect.sleep("5 millis");
        return start;
      });
      const waitThenReturn = Effect.fnUntraced(function* (before: Manager, after: Manager) {
        if (before !== after) yield* join(after, "b", 0);
        yield* join(after, "a", 1);
        yield* after.turnEnded("busy");
        const box = yield* Queue.take(served).pipe(Effect.timeout("5 seconds"));
        NodeAssert.equal(box, "a");
        NodeAssert.equal(yield* after.waitsFor("a"), undefined);
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* boot;
          const { unit } = yield* manager.wrapCommand({
            ...launch,
            threadId: "busy",
            command: "claude",
          });
          const first = yield* join(manager, "a", 0);
          yield* join(manager, "b", 2);
          yield* manager.releaseUnit(unit!);
          if (cut !== "stopped") return;
          yield* Fiber.interrupt(first);
          yield* waitThenReturn(manager, manager);
        }),
      );
      if (cut !== "stopped") {
        yield* Effect.scoped(Effect.flatMap(boot, (after) => waitThenReturn(null!, after)));
      }
      NodeFS.rmSync(stateDir, { recursive: true });
    }).pipe(Effect.runPromise),
  );
}

NodeTest.it("a chat goes on in its paused box however late its waking is reported", async () => {
  const stateDir = tempDir();
  const { client, connect } = fakeBoxes();
  const options = {
    stateDir,
    connect,
    defaultEnabled: true,
    poolSize: 0,
    lingerSeconds: 180,
    extraUsd: 0,
  };
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({ ...options, client });
    const { unit } = yield* manager.wrapCommand({ ...launch, command: "claude" });
    yield* manager.releaseUnit(unit!);
  }).pipe(Effect.scoped, Effect.runPromise);
  await Effect.runPromise(client.suspendMachine("m1"));
  const waking = (resumeMachine: InstaBoxClient["resumeMachine"], canConnect: boolean) =>
    Effect.gen(function* () {
      const manager = yield* makeInstaBoxThreadManager({
        ...options,
        client: { ...client, resumeMachine },
        connect: canConnect
          ? connect
          : () => Effect.fail(new BoxError({ step: "connecting", detail: "asleep" })),
      });
      // Not in this fiber: a start cannot be interrupted, so a timeout would wait for it.
      const start = yield* manager
        .wrapCommand({ ...launch, command: "claude" })
        .pipe(Effect.exit, Effect.forkDetach({ startImmediately: true }));
      return yield* Fiber.join(start).pipe(Effect.timeout("3 seconds"));
    }).pipe(Effect.scoped, Effect.runPromise);
  const silent = (id: string) => Effect.andThen(client.resumeMachine(id), Effect.never);
  NodeAssert.equal((await waking(silent, true))._tag, "Success");
  await Effect.runPromise(client.suspendMachine("m1"));
  const refused = () =>
    Effect.fail(
      new InstaBoxApiError({ status: 500, method: "POST", path: "/resume", detail: "refused" }),
    );
  const failed = await waking(refused, false);
  NodeAssert.match(JSON.stringify(failed), /refused/, "a wake that fails says so at once");
  NodeFS.rmSync(stateDir, { recursive: true });
});

for (const late of ["its creation is reported", "the account can look it up"]) {
  NodeTest.it(`a chat starts in its new box however late ${late}`, async () => {
    const stateDir = tempDir();
    const { machines, client, connect } = fakeBoxes();
    let looks = 0;
    await Effect.gen(function* () {
      const manager = yield* makeInstaBoxThreadManager({
        stateDir,
        client: {
          ...client,
          createMachine: (input) =>
            late.startsWith("its")
              ? Effect.andThen(client.createMachine(input), Effect.never)
              : client.createMachine(input),
          getMachine: (id) =>
            late.startsWith("the") && (looks += 1) <= 2
              ? Effect.succeed(null)
              : client.getMachine(id),
        },
        connect,
        defaultEnabled: true,
        poolSize: 0,
        lingerSeconds: 180,
        extraUsd: 0,
      });
      yield* manager
        .wrapCommand({ ...launch, command: "claude" })
        .pipe(
          Effect.forkScoped({ startImmediately: true }),
          Effect.flatMap(Fiber.join),
          Effect.timeout("6 seconds"),
        );
      NodeAssert.equal((yield* manager.getThreadRecord("one"))?.machineId, "m1");
      NodeAssert.deepEqual([...machines.keys()], ["m1"]);
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true });
  });
}

NodeTest.it("a box from before images makes room, once its work is kept", async () => {
  const stateDir = tempDir();
  const old = { threadId: "old", executionHost: "instabox", machineId: "o1", machineName: "t3-o" };
  const at = "2026-12-27T01:59:00Z";
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "instabox-threads.json"),
    JSON.stringify({ version: 1, threads: { old: { ...old, createdAt: at, lastUsedAt: at } } }),
  );
  // Stands in for ssh: a box that cannot be read, then one that holds a file.
  const bin = NodePath.join(stateDir, "bin");
  NodeFS.mkdirSync(bin);
  const ssh = (does: string) =>
    NodeFS.writeFileSync(NodePath.join(bin, "ssh"), `#!/bin/sh\n${does}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const { calls, machines, state, client, connect } = fakeBoxes();
  machines.set("o1", { id: "o1", name: "o1", state: "suspended" });
  state.diskGiB = 180;
  const token = {
    id: "",
    machineId: "",
    host: "h",
    port: 1,
    token: "t",
    command: "",
    expiresAt: "",
  };
  await Effect.gen(function* () {
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: {
        ...client,
        createSshToken: () => Effect.succeed(token),
        // It wakes, but InstaBox never reports that.
        resumeMachine: (id) => Effect.andThen(client.resumeMachine(id), Effect.never),
      },
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    ssh("exit 1");
    yield* manager.retire("old", "archived");
    NodeAssert.ok(machines.has("o1"), "a box whose work was not kept was deleted");
    NodeAssert.equal(machines.get("o1")?.state, "suspended");
    ssh("echo work");
    yield* manager.wrapCommand({ ...launch, command: "claude" });
  }).pipe(Effect.scoped, Effect.runPromise);
  process.env.PATH = path;
  NodeAssert.ok(calls.includes("deleted o1"));
  const [kept] = NodeFS.globSync(NodePath.join(stateDir, "boxes/threads/*/old-box.tar.gz"));
  NodeAssert.equal(NodeFS.readFileSync(kept!, "utf8"), "work\n");
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("the box idle longest makes room though never saved, or says why it cannot", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const record = (threadId: string, lastUsedAt: string, more: object) => ({
      [threadId]: {
        threadId,
        executionHost: "instabox",
        machineId: threadId,
        machineName: `t3-${threadId}`,
        createdAt: lastUsedAt,
        lastUsedAt,
        ...more,
      },
    });
    const image = "t3os-base-1";
    const threads = {
      ...record("import", "2026-12-27T02:00:00Z", { image }),
      ...record("before", "2026-12-27T03:00:00Z", { image, saved: true }),
    };
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({ version: 1, threads }),
    );
    const { calls, machines, state, client, connect } = fakeBoxes();
    for (const id of Object.keys(threads)) machines.set(id, { id, name: id, state: "suspended" });
    state.diskGiB = 160;
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const deleted = () => calls.filter((call) => call.startsWith("deleted"));
    state.failSaves = true;
    yield* manager.wrapCommand({ ...launch, command: "claude" }).pipe(Effect.ignore);
    NodeAssert.deepEqual(deleted(), ["deleted before"], "one that cannot be saved is kept");
    state.failSaves = false;
    yield* manager.wrapCommand({ ...launch, command: "claude" });
    const waits = yield* manager
      .wrapCommand({ ...launch, threadId: "two", command: "claude" })
      .pipe(Effect.forkChild);
    yield* manager.names.pipe(
      Stream.filter(({ names }) => names.two === "waiting for a box"),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("3 seconds"),
    );
    NodeAssert.match(
      (yield* manager.waitsFor("two"))!,
      /The idle box of import could not make room: .*disk full/,
    );
    yield* Fiber.interrupt(waits);
    NodeFS.rmSync(stateDir, { recursive: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it("one box whose saving never ends does not hold up the line", { timeout: 10_000 }, () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const image = "t3os-base-1";
    const old = (threadId: string, hour: number, saved?: true) => ({
      threadId,
      executionHost: "instabox",
      createdAt: "2026-12-01T00:00:00Z",
      lastUsedAt: `2026-12-27T0${hour}:00:00Z`,
      machineId: threadId,
      machineName: threadId,
      image,
      midTurn: false,
      saved,
    });
    const threads = { import: old("import", 2), before: old("before", 3, true) };
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({ version: 1, threads }),
    );
    const { calls, machines, state, client, connect } = fakeBoxes();
    for (const id of Object.keys(threads)) machines.set(id, { id, name: id, state: "suspended" });
    state.diskGiB = 160;
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const saving = yield* Queue.unbounded<() => void>();
    state.hang = (end) => void Queue.offerUnsafe(saving, end);
    const started = yield* manager
      .wrapCommand({ ...launch, command: "claude" })
      .pipe(Effect.forkChild);
    const end = yield* Queue.take(saving);
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(started);
    NodeAssert.deepEqual(
      calls.filter((call) => call.startsWith("deleted")),
      ["deleted before"],
    );
    // A server that stops waits a while for it.
    end();
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);

NodeTest.it("an idle box that was never saved is saved and goes before one used later", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const image = "t3os-base-1";
    const at = (lastUsedAt: string, machineId: string, saved?: boolean) => ({
      threadId: machineId,
      executionHost: "instabox",
      machineId,
      machineName: `t3-${machineId}`,
      createdAt: lastUsedAt,
      lastUsedAt,
      image,
      saved,
    });
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({
        version: 1,
        threads: {
          later: at("2026-12-27T03:00:00Z", "later", true),
          import: at("2026-12-27T02:00:00Z", "import"),
        },
      }),
    );
    const { calls, machines, state, client, connect } = fakeBoxes();
    for (const id of ["later", "import"]) machines.set(id, { id, name: id, state: "suspended" });
    state.diskGiB = 160;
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
    const went = calls.filter((call) => /saved|deleted/.test(call));
    NodeAssert.deepEqual(went.slice(0, 2), ["saved", "deleted import"]);
    NodeAssert.ok(machines.has("later"));
    NodeFS.rmSync(stateDir, { recursive: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it("a helper of a chat that has a box goes before chats that came earlier", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const { state, client, connect } = fakeBoxes();
    // Room for two.
    state.diskGiB = 160;
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const parents: Record<string, string> = { helper: "lead", orphan: "nobody" };
    manager.onAboutThread((threadId) =>
      Effect.succeed({ writtenAt: null, startedBy: parents[threadId] ?? null }),
    );
    const start = (threadId: string) =>
      manager.wrapCommand({ ...launch, threadId, command: "claude" });
    yield* start("lead");
    const other = yield* start("other");
    const served = yield* Queue.unbounded<string>();
    for (const threadId of ["orphan", "earlier", "helper"]) {
      yield* start(threadId).pipe(
        Effect.andThen(Queue.offer(served, threadId)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* manager.names.pipe(
        Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("3 seconds"),
      );
    }
    NodeAssert.match((yield* manager.waitsFor("helper"))!, /number 1 of 3/);
    yield* manager.turnEnded("other");
    yield* manager.releaseUnit(other.unit!);
    NodeAssert.equal(yield* Queue.take(served).pipe(Effect.timeout("5 seconds")), "helper");
    NodeFS.rmSync(stateDir, { recursive: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it("a thread waits for a box instead of failing, and says so", async () => {
  const stateDir = tempDir();
  const { calls, state, client, connect } = fakeBoxes();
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
    state.diskGiB = 180;
    const first = yield* manager.wrapCommand({ ...launch, command: "claude" });
    const second = yield* manager
      .wrapCommand({ ...launch, threadId: "two", command: "claude" })
      .pipe(Effect.forkChild);
    const waits = (threadId: string) =>
      manager.names.pipe(
        Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
        Stream.take(1),
        Stream.runDrain,
      );
    yield* waits("two");
    // Stopping a thread that waits ends the wait, and the next one still gets its turn.
    const stopped = yield* manager
      .wrapCommand({ ...launch, threadId: "three", command: "claude" })
      .pipe(Effect.forkChild);
    yield* waits("three");
    const named = (threadId: string, name: RegExp | undefined) =>
      manager.names.pipe(
        Stream.filter(({ names }) =>
          name === undefined ? names[threadId] === undefined : name.test(names[threadId] ?? ""),
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("1 second"),
      );
    // Asked before the change, so it only ends when the app is told.
    const cleared = yield* named("three", undefined).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Fiber.interrupt(stopped).pipe(Effect.timeout("1 second"));
    yield* Fiber.join(cleared);
    yield* manager.turnEnded("one");
    yield* manager.releaseUnit(first.unit!);
    yield* Fiber.join(second);
    yield* named("two", /^instabox-[0-9a-f]{8}$/);
    NodeAssert.ok(calls.includes("deleted m1"));
  }).pipe(Effect.scoped, Effect.runPromise);
  NodeFS.rmSync(stateDir, { recursive: true });
});

NodeTest.it("our own server's boxes come first, cost nothing, and end with it", async () => {
  const { machines, state, client } = fakeBoxes();
  const containers = new Map<string, string>();
  let now = 0;
  const config = {
    ssh: "ours",
    address: "192.0.2.1",
    image: "t3box",
    slots: 1,
    cores: 12,
    until: "2026-12-28T22:00:00Z",
  };
  const run = async (command: string) => {
    const [, verb, ...rest] = command.split(" ");
    const id = /own_\w+/.exec(command)?.[0] ?? "";
    if (verb === "run") containers.set(id, "running");
    if (verb === "pause") containers.set(id, "paused");
    if (verb === "unpause") containers.set(id, "running");
    if (verb === "rm") containers.delete(id);
    const stdout =
      verb === "ps" && rest.length > 0
        ? [...containers].map(([name, at]) => `${name} ${at} 2201`).join("\n")
        : "";
    return { code: 0, stdout, stderr: "" };
  };
  const both = withOwnBoxes(
    client,
    () => config,
    () => now,
    () => run,
  );
  state.costUsd = 4.9;
  const image = { snapshotId: "sn", snapshotName: "t3os-base-1" };
  await Effect.gen(function* () {
    const budget = makeBoxBudget({ client: both, extraUsd: 0, runs: [], persist: () => {} });
    yield* budget.allowStart("needed");
    const ours = yield* both.createMachine({ name: "t3-a", baseImage: image });
    NodeAssert.ok(both.owns!(ours.id));
    NodeAssert.deepEqual(
      { ...(yield* both.createSshToken(ours.id)), id: "", machineId: "" },
      {
        id: "",
        machineId: "",
        host: "192.0.2.1",
        port: 2201,
        token: "t3",
        command: "",
        expiresAt: config.until,
      },
    );
    NodeAssert.match((yield* Effect.flip(budget.allowStart("needed"))).message, /credit/);
    yield* budget.allowStart("needed", ours.id);
    yield* both.suspendMachine(ours.id);
    NodeAssert.equal((yield* both.getMachine(ours.id))?.state, "suspended");
    yield* both.resumeMachine(ours.id);
    const next = yield* both.createMachine({ name: "t3-b", baseImage: image });
    NodeAssert.equal(both.owns!(next.id), false);
    NodeAssert.equal(machines.size, 1);
    now = Date.parse(config.until);
    NodeAssert.equal(yield* both.getMachine(ours.id), null);
    NodeAssert.equal(yield* both.ownRoom!, false);
  }).pipe(Effect.runPromise);
});

NodeTest.it("extra box money ends on its date instead of coming back every month", async () => {
  const usage = {
    costUsd: 20,
    includedUsd: 5,
    countedUntil: 0,
    allocatedDiskGiB: 0,
    includedDiskGiB: 200,
    startsLeftShare: 1,
  };
  const budget = (extraUntil: number | undefined) =>
    makeBoxBudget({
      client: { usage: () => Effect.succeed(usage) },
      extraUsd: 30,
      extraUntil,
      runs: [],
      persist: () => {},
    });
  await Effect.gen(function* () {
    yield* budget(Number.MAX_SAFE_INTEGER).allowStart("needed");
    yield* budget(undefined).allowStart("needed");
    NodeAssert.equal(yield* budget(1).exhausted, true);
    NodeAssert.equal(yield* budget(Number.NaN).exhausted, true);
  }).pipe(Effect.runPromise);
});

NodeTest.it(
  "a chat a person writes in goes first, and past the plan's disk if paid for",
  async () => {
    for (const extraUsd of [0, 10]) {
      const stateDir = tempDir();
      const { machines, state, client, connect } = fakeBoxes();
      // Room for one box.
      state.diskGiB = 180;
      let wroteLate = false;
      await Effect.gen(function* () {
        const manager = yield* makeInstaBoxThreadManager({
          stateDir,
          client,
          connect,
          defaultEnabled: true,
          poolSize: 0,
          lingerSeconds: 180,
          extraUsd,
        });
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        manager.onAboutThread((threadId) =>
          Effect.sync(() => ({
            startedBy: null,
            writtenAt:
              threadId === "hq" || (threadId === "late" && wroteLate)
                ? now
                : threadId === "old"
                  ? now - 2 * 24 * 3_600_000
                  : null,
          })),
        );
        const start = (threadId: string) =>
          manager.wrapCommand({ ...launch, threadId, command: "claude" });
        const served = yield* Queue.unbounded<{
          readonly threadId: string;
          readonly unit: string;
        }>();
        const ask = (threadId: string) =>
          start(threadId).pipe(
            Effect.flatMap(({ unit }) => Queue.offer(served, { threadId, unit: unit! })),
            Effect.forkScoped({ startImmediately: true }),
          );
        const shown = (threadId: string) =>
          manager.names.pipe(
            Stream.filter(({ names }) => names[threadId] === "waiting for a box"),
            Stream.take(1),
            Stream.runDrain,
          );
        const next = Queue.take(served).pipe(Effect.timeout("5 seconds"));
        const builder = (yield* start("builder")).unit!;
        yield* ask("old");
        yield* shown("old");
        yield* ask("late");
        yield* shown("late");
        yield* manager.wanted;
        yield* ask("hq");
        if (extraUsd === 0) {
          yield* shown("hq");
          NodeAssert.equal(machines.size, 1, "no money was approved, so it waits, but first");
          yield* manager.turnEnded("builder");
          yield* manager.releaseUnit(builder);
        }
        const hq = yield* next;
        NodeAssert.equal(hq.threadId, "hq");
        if (extraUsd > 0) {
          NodeAssert.equal(machines.size, 2);
          NodeAssert.equal(yield* Queue.size(served), 0, "the builders still wait");
          // One place past the plan, not one for each. The first to end only brings it back inside.
          yield* manager.turnEnded("builder");
          yield* manager.releaseUnit(builder);
        }
        wroteLate = true;
        yield* manager.turnEnded("hq");
        yield* manager.releaseUnit(hq.unit);
        NodeAssert.equal((yield* next).threadId, "late", "written in while it waited");
      }).pipe(Effect.scoped, Effect.runPromise);
      NodeFS.rmSync(stateDir, { recursive: true });
    }
  },
);

NodeTest.it(
  "disk past the plan is paid out of the extra money, also while boxes are paused",
  async () => {
    const HOUR = 3_600_000;
    const usage = {
      costUsd: 5,
      includedUsd: 5,
      countedUntil: 0,
      allocatedDiskGiB: 220,
      includedDiskGiB: 200,
      startsLeftShare: 1,
    };
    const runs: Array<BoxRun> = [];
    const budget = makeBoxBudget({
      client: { usage: () => Effect.succeed({ ...usage }) },
      extraUsd: 1,
      runs,
      persist: () => {},
    });
    await Effect.gen(function* () {
      NodeAssert.equal(yield* budget.boxesOver, 2);
      NodeAssert.equal(yield* budget.extraLeft, true);
      const { from } = runs[0]!;
      NodeAssert.ok(Math.abs(spentSince(runs, 0, from + 10 * HOUR) - 0.02) < 1e-9);
      yield* budget.boxesOver;
      NodeAssert.equal(runs.length, 1, "counted once");
      usage.allocatedDiskGiB = 200;
      yield* budget.boxesOver;
      NodeAssert.ok(
        runs.every(({ to }) => to !== null),
        "ends when the disk fits again",
      );
      usage.costUsd = 6;
      yield* budget.boxesOver;
      NodeAssert.equal(yield* budget.extraLeft, false);
    }).pipe(Effect.runPromise);
  },
);

NodeTest.it("boxes that hold nothing make room first, and none hides behind another", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const image = "t3os-base-1";
    const record = (threadId: string, hour: number, more: object) => ({
      [threadId]: {
        threadId,
        executionHost: "instabox",
        machineId: threadId,
        machineName: threadId,
        createdAt: "2026-12-27T00:00:00Z",
        lastUsedAt: `2026-12-27T0${hour}:00:00Z`,
        midTurn: false,
        ...more,
      },
    });
    const threads = {
      // From the first version, which wrote neither an image nor whether an agent ran.
      ...record("gone", 1, {}),
      ...record("lost", 2, { image, saved: false, folders: ["/w"] }),
      ...record("silent", 3, { image, saved: true, folders: ["/w"] }),
      ...record("worked", 4, { image, saved: true, folders: ["/w"] }),
      ...record("unused", 5, { image, saved: true, folders: [] }),
    };
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({ version: 1, threads }),
    );
    const { calls, machines, state, client, connect } = fakeBoxes();
    for (const id of ["silent", "worked", "unused"]) {
      machines.set(id, { id, name: id, state: "suspended" });
    }
    state.diskGiB = 140;
    const getMachine: InstaBoxClient["getMachine"] = (id) =>
      id === "silent"
        ? Effect.fail(
            new InstaBoxApiError({ status: 500, method: "GET", path: "/machines", detail: "busy" }),
          )
        : client.getMachine(id);
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client: { ...client, getMachine },
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const deleted = () => calls.filter((call) => call.startsWith("deleted"));
    yield* manager.wrapCommand({ ...launch, command: "claude" });
    NodeAssert.deepEqual(deleted(), ["deleted unused"], "the one no agent worked in goes first");
    yield* manager.wrapCommand({ ...launch, threadId: "two", command: "claude" });
    NodeAssert.deepEqual(deleted(), ["deleted unused", "deleted worked"]);
    NodeAssert.equal((yield* manager.getThreadRecord("gone"))?.machineId, undefined);
    NodeAssert.equal((yield* manager.getThreadRecord("lost"))?.machineId, "lost");
    const waits = yield* manager
      .wrapCommand({ ...launch, threadId: "three", command: "claude" })
      .pipe(Effect.forkChild);
    yield* manager.names.pipe(
      Stream.filter(({ names }) => names.three === "waiting for a box"),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("3 seconds"),
    );
    const said = (yield* manager.waitsFor("three"))!;
    NodeAssert.match(said, /idle box of lost could not make room: InstaBox does not find it/);
    NodeAssert.match(said, /idle box of silent could not make room: InstaBox was asked for it/);
    yield* Fiber.interrupt(waits);
    NodeFS.rmSync(stateDir, { recursive: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it(
  "evicts retired boxes ahead of idle boxes while preserving unsaved boxes on save failure",
  () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const image = "t3os-base-1";
      const threads = {
        idle: {
          threadId: "idle",
          executionHost: "instabox",
          machineId: "m-idle",
          machineName: "t3-idle",
          image,
          saved: true,
          folders: ["/w"],
          createdAt: "2026-12-27T01:00:00Z",
          lastUsedAt: "2026-12-27T01:00:00Z",
        },
        archived: {
          threadId: "archived",
          executionHost: "instabox",
          machineId: "m-arch",
          machineName: "t3-arch",
          image,
          saved: true,
          retired: "archived" as const,
          folders: ["/w"],
          createdAt: "2026-12-27T02:00:00Z",
          lastUsedAt: "2026-12-27T02:00:00Z",
        },
        unsaved: {
          threadId: "unsaved",
          executionHost: "instabox",
          machineId: "m-unsaved",
          machineName: "t3-unsaved",
          image,
          saved: false,
          folders: ["/w"],
          createdAt: "2026-12-27T03:00:00Z",
          lastUsedAt: "2026-12-27T03:00:00Z",
        },
      };
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "instabox-threads.json"),
        JSON.stringify({ version: 1, threads }),
      );
      const { calls, machines, state, client, connect } = fakeBoxes();
      for (const id of ["m-idle", "m-arch", "m-unsaved"]) {
        machines.set(id, { id, name: id, state: "suspended" });
      }
      state.diskGiB = 140;
      const manager = yield* makeInstaBoxThreadManager({
        stateDir,
        client,
        connect,
        defaultEnabled: true,
        poolSize: 0,
        lingerSeconds: 180,
        extraUsd: 0,
      });
      // Retired box is evicted before the older live idle box.
      yield* manager.wrapCommand({ ...launch, command: "claude" });
      NodeAssert.deepEqual(
        calls.filter((call) => call.startsWith("deleted")),
        ["deleted m-arch"],
        "retired box goes before idle live boxes",
      );

      // An unsaved box is never force-deleted when saving fails.
      state.failSaves = true;
      yield* manager.retire("unsaved", "archived");
      yield* manager.retire("unsaved", "archived");
      NodeAssert.ok(machines.has("m-unsaved"), "unsaved archived box is preserved on save failure");
      NodeFS.rmSync(stateDir, { recursive: true });
    }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it(
  "boots up to 4 InstaBox VMs concurrently without OwnBoxes serializing remote creation",
  async () => {
    NodeAssert.equal(VM_BOOT_CONCURRENCY, 4);
    const stateDir = tempDir();
    await Effect.gen(function* () {
      const fake = fakeBoxes();
      let inFlight = 0;
      let peak = 0;
      const gates: Array<Deferred.Deferred<void>> = [];
      const fourStarted = yield* Deferred.make<void>();
      const fifthStarted = yield* Deferred.make<void>();
      const rawClient: InstaBoxClient = {
        ...fake.client,
        createMachine: (input) =>
          Effect.gen(function* () {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            const gate = yield* Deferred.make<void>();
            gates.push(gate);
            if (gates.length === VM_BOOT_CONCURRENCY) {
              yield* Deferred.succeed(fourStarted, undefined);
            }
            if (gates.length === VM_BOOT_CONCURRENCY + 1) {
              yield* Deferred.succeed(fifthStarted, undefined);
            }
            const machine = yield* fake.client.createMachine(input);
            fake.machines.set(machine.id, { ...machine, state: "starting" });
            yield* Deferred.await(gate);
            fake.machines.set(machine.id, { ...machine, state: "running" });
            inFlight -= 1;
            return machine;
          }),
      };
      const wrapped = withOwnBoxes(
        rawClient,
        () => null,
        () => 0,
      );
      const manager = yield* makeInstaBoxThreadManager({
        stateDir,
        client: wrapped,
        connect: fake.connect,
        defaultEnabled: true,
        poolSize: 0,
        lingerSeconds: 180,
        extraUsd: 0,
      });
      const fibers = yield* Effect.forEach(["t1", "t2", "t3", "t4", "t5"], (threadId) =>
        Effect.forkChild(
          manager.wrapCommand({
            ...launch,
            threadId,
            command: "claude",
          }),
        ),
      );
      yield* Deferred.await(fourStarted);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      NodeAssert.equal(peak, 4, "up to 4 VMs boot concurrently");
      NodeAssert.equal(gates.length, 4, "5th VM waits for one of the 4 boot permits");
      for (const gate of gates) yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(fifthStarted);
      yield* Deferred.succeed(gates[4]!, undefined);
      yield* Effect.forEach(fibers, Fiber.join, { discard: true });
      NodeAssert.equal(peak, 4, "concurrency never exceeded 4");
    }).pipe(Effect.scoped, Effect.runPromise);
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  },
);

NodeTest.it("fails fast on terminal VM states without holding bootLock for 3 minutes", () =>
  Effect.gen(function* () {
    for (const state of ["failed", "error", "deleted", "dead", "terminated"]) {
      NodeAssert.equal(isTerminalVmState(state), true, state);
    }
    NodeAssert.equal(isTerminalVmState("running"), false);
    NodeAssert.equal(isTerminalVmState("starting"), false);

    // OwnBoxes maps Docker dead -> dead and removing -> deleted.
    const base = fakeBoxes().client;
    const own = withOwnBoxes(
      base,
      () => ({
        ssh: "h",
        address: "127.0.0.1",
        image: "img",
        slots: 2,
        cores: 8,
        until: "2099-01-01T00:00:00Z",
      }),
      () => 0,
      () => async () => ({
        code: 0,
        stdout: "own_dead dead 2201\nown_rm removing 2202\n",
        stderr: "",
      }),
    );
    NodeAssert.equal((yield* own.getMachine("own_dead"))?.state, "dead");
    NodeAssert.equal((yield* own.getMachine("own_rm"))?.state, "deleted");

    const stateDir = tempDir();
    const { machines, client, connect } = fakeBoxes();
    machines.set("m-dead", { id: "m-dead", name: "m-dead", state: "failed" });
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({
        version: 1,
        threads: {
          t1: {
            threadId: "t1",
            executionHost: "instabox",
            machineId: "m-dead",
            machineName: "m-dead",
            image: "t3os-base-1",
            saved: true,
            folders: ["/w"],
            createdAt: "2026-12-27T00:00:00Z",
            lastUsedAt: "2026-12-27T00:00:00Z",
          },
        },
      }),
    );
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    const result = yield* manager
      .wrapCommand({ ...launch, threadId: "t1", command: "claude" })
      .pipe(Effect.timeout("5 seconds"), Effect.result);
    NodeAssert.equal(result._tag, "Failure");
    NodeAssert.match(String(result.failure.message), /terminal state 'failed'/);
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it("reconcile closes orphaned open runs and prunes dead boxes/ dirs", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const boxesDir = NodePath.join(stateDir, "boxes");
    for (const dir of ["threads", "shells", "gateway", "m-owned", "m-deleted", "m-live"]) {
      NodeFS.mkdirSync(NodePath.join(boxesDir, dir), { recursive: true });
    }
    NodeFS.writeFileSync(NodePath.join(boxesDir, "gateway", "ca.pem"), "kept");
    const { machines, calls, client, connect } = fakeBoxes();
    machines.set("m-owned", { id: "m-owned", name: "m-owned", state: "suspended" });
    machines.set("m-live", { id: "m-live", name: "m-live", state: "running" });
    machines.set("m-orphan-run", { id: "m-orphan-run", name: "m-orphan-run", state: "running" });
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "instabox-threads.json"),
      JSON.stringify({
        version: 1,
        threads: {
          owner: {
            threadId: "owner",
            executionHost: "instabox",
            machineId: "m-owned",
            machineName: "m-owned",
            image: "t3os-base-1",
            saved: true,
            folders: ["/w"],
            createdAt: "2026-12-27T00:00:00Z",
            lastUsedAt: "2026-12-27T00:00:00Z",
          },
        },
        runs: [
          { machineId: "m-owned", from: 1000, to: null },
          { machineId: "m-orphan-gone", from: 1000, to: null },
          { machineId: "m-orphan-run", from: 1000, to: null },
          { machineId: "disk past the plan", from: 1000, to: null, usdPerHour: 0.01 },
        ],
      }),
    );
    const manager = yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      connect,
      defaultEnabled: true,
      poolSize: 0,
      lingerSeconds: 180,
      extraUsd: 0,
    });
    yield* manager.reconcile!();
    const saved = JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir, "instabox-threads.json"), "utf8"),
    ) as { runs: ReadonlyArray<{ machineId: string; to: number | null }> };
    const runOf = (id: string) => saved.runs.find((run) => run.machineId === id);
    NodeAssert.equal(runOf("m-owned")?.to, null, "owned run stays open");
    NodeAssert.equal(runOf("disk past the plan")?.to, null, "disk run stays open");
    NodeAssert.notEqual(runOf("m-orphan-gone")?.to, null, "gone orphan run is closed");
    NodeAssert.notEqual(runOf("m-orphan-run")?.to, null, "running orphan run is closed");
    NodeAssert.ok(
      calls.includes("suspended m-orphan-run"),
      "running orphan box is suspended before closing its run",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "m-deleted")), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "m-owned")), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "m-live")), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "threads")), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "shells")), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(boxesDir, "gateway")), true);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxesDir, "gateway", "ca.pem"), "utf8"),
      "kept",
    );
    NodeFS.rmSync(stateDir, { recursive: true, force: true });
  }).pipe(Effect.scoped, Effect.runPromise),
);

NodeTest.it(
  "wrapCommand requests OpenCode DB restore only for OpenCode and deduplicates made.roots in bring",
  () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const folder = NodePath.join(stateDir, "work");
      const extraRoot = NodePath.join(stateDir, "extra-repo");
      NodeFS.mkdirSync(NodePath.join(folder, ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(extraRoot, ".git"), { recursive: true });
      const { machines, client, connect } = fakeBoxes();
      machines.set("m-new", { id: "m-new", name: "m-new", state: "running" });
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "instabox-threads.json"),
        JSON.stringify({
          version: 1,
          threads: {
            t1: {
              threadId: "t1",
              executionHost: "instabox",
              machineId: "m-new",
              machineName: "m-new",
              image: "t3os-base-1",
              saved: true,
              folders: [folder],
              made: {
                machineId: "m-old",
                roots: [folder, extraRoot, extraRoot],
              },
              createdAt: "2026-12-27T00:00:00Z",
              lastUsedAt: "2026-12-27T00:00:00Z",
            },
          },
        }),
      );
      const saveCalls: Array<{ readonly restoreOpenCode: boolean }> = [];
      const syncedRoots: Array<string> = [];
      const manager = yield* makeInstaBoxThreadManager({
        stateDir,
        client,
        connect: () =>
          Effect.map(connect(), (box) => ({
            ...box,
            save: async (
              _cwd: string,
              _rested?: boolean,
              options?: { readonly restoreOpenCode?: boolean },
            ) => {
              saveCalls.push({ restoreOpenCode: options?.restoreOpenCode === true });
              return [];
            },
            sync: {
              ...box.sync,
              sync: async (root: string) => {
                syncedRoots.push(root);
                return { notes: [], changed: false };
              },
            },
          })),
        defaultEnabled: true,
        poolSize: 0,
        lingerSeconds: 180,
        extraUsd: 0,
      });

      yield* manager.wrapCommand({
        ...launch,
        threadId: "t1",
        name: "antigravity",
        command: "agy",
        cwd: folder,
      });
      NodeAssert.deepEqual(saveCalls, [{ restoreOpenCode: false }]);
      NodeAssert.deepEqual(syncedRoots, [extraRoot]);

      yield* manager.wrapCommand({
        ...launch,
        threadId: "t1",
        name: "opencode",
        command: "opencode",
        cwd: folder,
      });
      NodeAssert.deepEqual(saveCalls, [{ restoreOpenCode: false }, { restoreOpenCode: true }]);
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }).pipe(Effect.scoped, Effect.runPromise),
);
