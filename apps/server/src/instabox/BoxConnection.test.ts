// oxlint-disable effecttsgo/node-builtin-import, t3code/no-real-time-wait-in-tests -- drives a real connection's programs, which watch real files, through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

import { BoxConnection } from "./BoxConnection.ts";
import type { BoxGateway } from "./BoxGateway.ts";

const has = (command: string) =>
  NodeChildProcess.spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

/** Plays ssh with this machine as the box. */
const SSH = `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    -M) master=1; shift ;;
    -S) socket="$2"; shift 2 ;;
    -o|-i|-p|-R|-L) shift 2 ;;
    -*) shift ;;
    *) shift; break ;;
  esac
done
[ -z "$master" ] || { : > "$socket"; exec sleep 1000; }
exec sh -c "$*"
`;

NodeTest.it(
  "a box counts as changed until all of it is saved, and again after an edit",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-connection-"));
    const home = NodePath.join(dir, "home");
    const root = NodePath.join(home, "Projects/repo");
    const bin = NodePath.join(dir, "bin");
    for (const folder of [root, bin]) NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(bin, "ssh"), SSH, { mode: 0o755 });
    NodeChildProcess.execFileSync("sh", [
      "-c",
      `cd '${root}' && git init -q -b main && echo one > a && git add a && git -c user.name=t -c user.email=t@t commit -qm one`,
    ]);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const keyFile = NodePath.join(dir, "key");
    NodeFS.writeFileSync(keyFile, "");
    NodeFS.writeFileSync(`${keyFile}.pub`, "");
    const gateway = {
      port: 1,
      certificate: "",
      secretFor: () => "pass",
      placeholder: () => "none",
      target: (port: number) => port,
      allow: () => {},
    } as unknown as BoxGateway;
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        imageTime: 0,
        stateDir: NodePath.join(dir, "state"),
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        // Else it would end every agent on this machine.
        saved: true,
      },
      () => Promise.reject(new Error("it is prepared")),
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    const control = NodePath.join(home, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(dir, "state/helper.mjs"), `${control}/helper.mjs`);
    NodeFS.writeFileSync(`${control}/bin/plain`, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    box.claim({ threadId: "one", threadDir: NodePath.join(dir, "thread") });
    /** Saves as the server does, until the box has nothing more to say. */
    const settles = async () => {
      for (let saves = 0; saves < 8; saves += 1) {
        await box.saveAll();
        await NodeTimersPromises.setTimeout(1500);
        if (!box.changed) return true;
      }
      return false;
    };

    NodeAssert.equal(box.changed, true, "nothing watches yet");
    await box.save(root);
    NodeAssert.ok(await settles(), "a quiet box becomes saved");
    NodeFS.writeFileSync(NodePath.join(root, "a"), "two\n");
    for (let waited = 0; !box.changed && waited < 60; waited += 1)
      await NodeTimersPromises.setTimeout(100);
    NodeAssert.equal(box.changed, true, "an edit");
    NodeAssert.ok(await settles(), "saved once more");
    box.close();
    NodeAssert.equal(box.changed, true, "without its connection it cannot tell");
  },
);
