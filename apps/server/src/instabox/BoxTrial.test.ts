// oxlint-disable effecttsgo/node-builtin-import -- drives the command a release is tried with through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeStreamConsumers from "node:stream/consumers";

import { FAKE_SSH, fakeCommand } from "./fakeBox.ts";

const has = (command: string) =>
  NodeChildProcess.spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
const skip = !has("rsync") || !has("python3") || !NodeFS.existsSync("/proc/self/stat");

interface Account {
  readonly allocatedDiskGiB?: number;
  readonly costUSD?: number;
  /** What the account answers to the setup of a box. */
  readonly exec?: typeof fakeCommand;
}

/** Runs the trial against an account that is played here, and tells what became of the box. */
async function trial({ allocatedDiskGiB = 20, costUSD = 1, exec = fakeCommand }: Account) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-trial-"));
  const at = (name: string) => NodePath.join(dir, name);
  const [home, bin, folder] = [at("home"), at("bin"), at("home/trials")];
  for (const made of [home, bin, folder]) NodeFS.mkdirSync(made);
  NodeFS.writeFileSync(at("bin/ssh"), FAKE_SSH, { mode: 0o755 });
  for (const agent of ["claude", "codex"]) {
    NodeFS.writeFileSync(at(`bin/${agent}`), "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
  }
  // A trial that was cut off left its box behind.
  NodeFS.mkdirSync(at("home/trials/999999999"));
  NodeFS.writeFileSync(at("home/trials/999999999/box-to-delete"), "old");
  const boxes = new Set(["old"]);
  const made: Array<string> = [];
  const machine = (id: string) => ({ id, name: id, state: "running" });
  const answer = async (request: NodeHttp.IncomingMessage) => {
    const path = `${request.method} ${request.url}`;
    const id = request.url!.split("/")[2]!;
    const body = await NodeStreamConsumers.text(request);
    if (path === "GET /usage") {
      const starts = { windows: [{ included: 100, used: 1 }] };
      const ratedUntil = "2026-12-28T00:00:00Z";
      return {
        cost: {
          costUSD,
          allowanceUSD: 5,
          ratedUntil,
          allocatedDiskGiB,
          includedDiskGiB: 200,
          starts,
        },
      };
    }
    if (path === "GET /snapshots") {
      const name = "t3os-base-20261228000000";
      return { snapshots: [{ id: "s", name, status: "ready", createdAt: "1" }] };
    }
    if (path.startsWith("GET /operations/")) return { id, state: "succeeded" };
    if (path === "POST /machines") {
      boxes.add("new");
      made.push("new");
      return { id: "op", machineId: "new", state: "running" };
    }
    if (path.endsWith("/ssh-tokens")) return { host: "none", port: 1, token: "none" };
    if (path.endsWith("/exec")) return exec(id, JSON.parse(body).cmd);
    if (path.startsWith("DELETE ")) {
      boxes.delete(id);
      return { id: "op", machineId: id, state: "running" };
    }
    return boxes.has(id) ? machine(id) : null;
  };
  const server = NodeHttp.createServer((request, response) => {
    answer(request).then(
      (found) => response.writeHead(found === null ? 404 : 200).end(JSON.stringify(found)),
      (error: { status?: number; detail?: string }) =>
        response.writeHead(error.status ?? 500).end(error.detail ?? String(error)),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const { T3CODE_BOX_UNIT: _, ...env } = process.env;
  const child = NodeChildProcess.spawn(
    "node",
    ["src/bin.ts", "__try-box", "--live", at("none"), "--folder", folder],
    {
      cwd: NodePath.join(import.meta.dirname, "../.."),
      env: {
        ...env,
        HOME: home,
        HOME_IN_BOX: home,
        PATH: `${bin}:${env.PATH}`,
        INSTABOX_API_KEY: "none",
        INSTABOX_API_BASE_URL: `http://127.0.0.1:${port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  const said = await Promise.all([child.stdout, child.stderr].map(NodeStreamConsumers.text));
  const code = await ended;
  server.close();
  const left = NodeFS.readdirSync(folder).filter((name) =>
    NodeFS.existsSync(NodePath.join(folder, name, "box-to-delete")),
  );
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeAssert.deepEqual([...boxes, ...left], [], "no box is left");
  return { code, said: said.join("\n"), made };
}

NodeTest.it("a build that can serve a chat passes, and its box is deleted", { skip }, async () => {
  const { code, said, made } = await trial({});
  NodeAssert.equal(code, 0, said);
  NodeAssert.match(said, /Tried on a real InstaBox/);
  NodeAssert.equal(made.length, 1);
});

NodeTest.it(
  "a build whose box cannot be set up fails, and its box is deleted",
  { skip },
  async () => {
    const { code, said } = await trial({
      // As when the setup had outgrown what InstaBox takes.
      exec: (id, cmd) => fakeCommand(id, cmd + "#".repeat(65_536)),
    });
    NodeAssert.notEqual(code, 0);
    NodeAssert.match(said, /\/exec failed \(400\)/);
  },
);

NodeTest.it("with no place or no credit nothing is made, and it says so", { skip }, async () => {
  const full = await trial({ allocatedDiskGiB: 200 });
  NodeAssert.notEqual(full.code, 0);
  NodeAssert.match(full.said, /NOT TRIED: .*no place free/);
  const spent = await trial({ costUSD: 4.9 });
  NodeAssert.notEqual(spent.code, 0);
  NodeAssert.match(spent.said, /box credit is used up/);
  NodeAssert.deepEqual([...full.made, ...spent.made], []);
});
