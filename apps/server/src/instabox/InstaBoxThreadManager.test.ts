// oxlint-disable effecttsgo/node-builtin-import -- uses temp dirs and node:test for fast offline checks.
// oxlint-disable t3code/no-manual-effect-runtime-in-tests -- vitest is banned in this repo; node --test runs Effect programs via runPromise.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as Effect from "effect/Effect";

import {
  type InstaBoxClient,
  type InstaBoxMachine,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";
import { isInstaBoxUnit, makeInstaBoxThreadManager } from "./InstaBoxThreadManager.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

NodeTest.describe("InstaBoxClient", () => {
  NodeTest.it("loads API key from env first, then ~/.secrets/instabox-api-key.txt", () => {
    const home = makeTempDir("t3-ibx-home-");
    try {
      const secretsDir = NodePath.join(home, ".secrets");
      NodeFS.mkdirSync(secretsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(secretsDir, "instabox-api-key.txt"), "ibk_from_file\n");

      NodeAssert.equal(
        loadInstaBoxApiKey({ INSTABOX_API_KEY: "  ibk_from_env  " }, home),
        "ibk_from_env",
      );
      NodeAssert.equal(loadInstaBoxApiKey({}, home), "ibk_from_file");
      NodeAssert.equal(loadInstaBoxApiKey({}, NodePath.join(home, "missing")), null);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  NodeTest.it(
    "prefers snapshot t3os-base when ready and falls back to universal template",
    async () => {
      const withSnapshot = makeInstaBoxClient({
        apiKey: "ibk_test",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              snapshots: [{ id: "sn_123", name: "t3os-base", state: "ready" }],
            }),
            { status: 200 },
          ),
      });
      NodeAssert.deepEqual(await Effect.runPromise(withSnapshot.resolveBaseImage()), {
        kind: "snapshot",
        snapshotId: "sn_123",
        snapshotName: "t3os-base",
      });

      const withoutSnapshot = makeInstaBoxClient({
        apiKey: "ibk_test",
        fetchImpl: async () => new Response(JSON.stringify({ snapshots: [] }), { status: 200 }),
      });
      NodeAssert.deepEqual(await Effect.runPromise(withoutSnapshot.resolveBaseImage()), {
        kind: "template",
        templateId: "universal",
      });
    },
  );
});

NodeTest.describe("InstaBoxThreadManager", () => {
  NodeTest.it(
    "creates a per-thread VM, wraps via SSH, suspends on release, and resumes on next turn",
    async () => {
      const stateDir = makeTempDir("t3-ibx-state-");
      const machines = new Map<string, InstaBoxMachine>();
      const calls: Array<string> = [];
      let nextId = 1;

      const fakeClient: InstaBoxClient = {
        resolveBaseImage: () => Effect.succeed({ kind: "template", templateId: "universal" }),
        createMachine: ({ name, metadata }) =>
          Effect.sync(() => {
            calls.push(`create:${name}`);
            const machine: InstaBoxMachine = {
              id: `m_${nextId++}`,
              name,
              state: "running",
              metadata,
            };
            machines.set(machine.id, machine);
            return machine;
          }),
        getMachine: (id) => Effect.sync(() => machines.get(id) ?? null),
        resumeMachine: (id) =>
          Effect.sync(() => {
            calls.push(`resume:${id}`);
            const current = machines.get(id)!;
            const resumed = { ...current, state: "running" };
            machines.set(id, resumed);
            return resumed;
          }),
        suspendMachine: (id) =>
          Effect.sync(() => {
            calls.push(`suspend:${id}`);
            const current = machines.get(id)!;
            machines.set(id, { ...current, state: "suspended" });
          }),
        deleteMachine: (id) =>
          Effect.sync(() => {
            calls.push(`delete:${id}`);
            machines.delete(id);
          }),
        createSshToken: (id) =>
          Effect.sync(() => {
            calls.push(`ssh-token:${id}`);
            return {
              id: "cn_1",
              machineId: id,
              host: "ssh.instabox.sh",
              port: 2222,
              token: "ibssh_tok1",
              command: "ssh -p 2222 ibssh_tok1@ssh.instabox.sh",
              expiresAt: "2099-01-01T00:00:00Z",
            };
          }),
        exec: () =>
          Effect.succeed({
            stdout: "",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            truncated: false,
            oomKilled: false,
          }),
      };

      try {
        const manager = makeInstaBoxThreadManager({
          stateDir,
          client: fakeClient,
          defaultEnabled: true,
        });

        NodeAssert.equal(await Effect.runPromise(manager.shouldUseInstaBox("thread-1")), true);

        const first = await Effect.runPromise(
          manager.wrapCommand({
            threadId: "thread-1",
            command: "/srv/t3/.local/bin/claude",
            args: ["--print", "hello world"],
            env: {
              ANTHROPIC_API_KEY: "sk-ant-test",
              INSTABOX_API_KEY: "ibk_must_not_leak",
              ANTHROPIC_BASE_URL: "http://127.0.0.1:8317",
            },
            shell: "/bin/sh",
            sshBin: "/usr/bin/ssh",
          }),
        );

        NodeAssert.ok(first.unit);
        NodeAssert.equal(isInstaBoxUnit(first.unit), true);
        NodeAssert.equal(first.command, "/bin/sh");
        NodeAssert.ok(first.args.includes("/usr/bin/ssh"));
        NodeAssert.ok(first.args.includes("ibssh_tok1@ssh.instabox.sh"));
        NodeAssert.ok(first.args.includes("claude"));
        NodeAssert.equal(first.args.join(" ").includes("ibk_must_not_leak"), false);
        NodeAssert.equal(first.args.join(" ").includes("127.0.0.1:8317"), false);
        NodeAssert.deepEqual(calls, ["create:t3-4b0a5fefc328", "ssh-token:m_1"]);

        await Effect.runPromise(manager.releaseUnit(first.unit));
        NodeAssert.equal(machines.get("m_1")?.state, "suspended");
        NodeAssert.ok(calls.includes("suspend:m_1"));

        const reloaded = makeInstaBoxThreadManager({
          stateDir,
          client: fakeClient,
          defaultEnabled: true,
        });
        const second = await Effect.runPromise(
          reloaded.wrapCommand({
            threadId: "thread-1",
            command: "/srv/t3/.local/bin/claude",
            args: [],
            shell: "/bin/sh",
          }),
        );
        NodeAssert.ok(second.unit?.includes("m_1"));
        NodeAssert.equal(machines.get("m_1")?.state, "running");
        NodeAssert.ok(calls.includes("resume:m_1"));
        NodeAssert.equal(machines.size, 1);

        await Effect.runPromise(reloaded.setExecutionHost("thread-local", "local"));
        NodeAssert.equal(
          await Effect.runPromise(reloaded.shouldUseInstaBox("thread-local")),
          false,
        );
        NodeAssert.equal(
          await Effect.runPromise(reloaded.shouldUseInstaBox("thread-1", { T3CODE_INSTABOX: "0" })),
          false,
        );
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );
});
