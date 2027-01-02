// oxlint-disable effecttsgo/node-builtin-import, t3code/no-real-time-wait-in-tests -- drives a real connection's programs, which watch real files, through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

import {
  BoxConnection,
  changedSince,
  PROBE_CONNECT_TIMEOUT_SECONDS,
  PROBE_MS,
} from "./BoxConnection.ts";
import { PROGRAM_RSYNC_FLAGS } from "./boxHome.ts";
import type { BoxGateway } from "./BoxGateway.ts";
import { BOX_HELPER } from "./BoxHelper.ts";
import { antigravityOutputFiles } from "./BoxShell.ts";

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
# Full for as long as the file named in "full" is there.
full="$(dirname "$0")/../full"
if [ -z "$master" ] && [ -f "$full" ] && [ -e "$(cat "$full")" ]; then
  case "$*" in *reserve*) ;; *) echo "write failed: No space left on device" >&2; exit 1 ;; esac
fi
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
    const { prepare } = box as unknown as { prepare: string };
    NodeAssert.ok(prepare.length < 65_536, "InstaBox takes no longer command");
    NodeChildProcess.execFileSync("sh", ["-c", prepare]);
    NodeAssert.equal(NodeFS.readFileSync(`${control}/helper.mjs`, "utf8"), BOX_HELPER);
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

    const reserve = NodePath.join(control, "reserve");
    const full = NodePath.join(dir, "full");
    NodeFS.writeFileSync(reserve, "set aside");
    NodeFS.writeFileSync(full, reserve);
    NodeFS.writeFileSync(NodePath.join(root, "a"), "three\n");
    await box.save(root);
    NodeAssert.ok(!NodeFS.existsSync(reserve), "a full box gives up what was set aside");
    NodeAssert.equal(box.takeLowSpace(), null, "and its work is saved after all");
    // Nothing helps: this file is never given up.
    NodeFS.writeFileSync(full, full);
    await NodeAssert.rejects(box.save(root), /No space left/);
    NodeAssert.deepEqual(box.takeLowSpace(), { freeBytes: 0, unsaved: true });
    await NodeAssert.rejects(box.save(root), /No space left/);
    NodeAssert.equal(box.takeLowSpace(), null, "told once, not at every try");
    NodeFS.rmSync(full);
    await box.save(root);
    box.close();
    NodeAssert.equal(box.changed, true, "without its connection it cannot tell");
  },
);

NodeTest.it("the box's own look tells once that its disk is nearly full", async (test) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-space-"));
  const helper = NodePath.join(dir, "helper.mjs");
  NodeFS.writeFileSync(helper, BOX_HELPER);
  const look = async (lowBytes: number) => {
    const what = {
      folders: [],
      chats: [],
      database: null,
      everyMs: 100,
      reserve: NodePath.join(dir, "reserve"),
      lowBytes,
      reserveBytes: 4096,
    };
    const child = NodeChildProcess.spawn(process.execPath, [helper, "watch", JSON.stringify(what)]);
    test.after(() => child.kill());
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    for (let waited = 0; !said.includes("\n") && waited < 100; waited += 1)
      await NodeTimersPromises.setTimeout(50);
    await NodeTimersPromises.setTimeout(6000);
    return said.split("\n").filter((line) => line.startsWith("low ")).length;
  };
  const [plenty, nearlyFull] = await Promise.all([look(1), look(Number.MAX_SAFE_INTEGER)]);
  NodeAssert.equal(plenty, 0);
  NodeAssert.equal(nearlyFull, 1);
  NodeAssert.equal(NodeFS.statSync(NodePath.join(dir, "reserve")).size, 4096);
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

NodeTest.it(
  "verifies critical launchers and hook configs by content on first connect even when older than image",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-verify-"));
    const home = NodePath.join(dir, "home");
    const boxHome = NodePath.join(dir, "box-home");
    const bin = NodePath.join(dir, "bin");
    for (const folder of [
      NodePath.join(home, ".blood/bin"),
      NodePath.join(home, ".blood/prof"),
      NodePath.join(home, ".local/bin"),
      NodePath.join(home, ".codex"),
      NodePath.join(home, ".claude"),
      NodePath.join(boxHome, ".blood/bin"),
      NodePath.join(boxHome, ".blood/prof"),
      NodePath.join(boxHome, ".local/bin"),
      NodePath.join(boxHome, ".codex"),
      NodePath.join(boxHome, ".claude"),
      bin,
    ]) {
      NodeFS.mkdirSync(folder, { recursive: true });
    }
    const critical: ReadonlyArray<readonly [string, string, string]> = [
      [".blood/bin/blood", "#!/bin/sh\necho NEW1\n", "#!/bin/sh\necho OLD1\n"],
      [".blood/prof/libprof.so", "PROF-NEW", "PROF-OLD"],
      [".blood/prof/libcnt.so", "CNT-NEW!", "CNT-OLD!"],
      [".local/bin/agent-guard", "#!/bin/sh\necho NEW2\n", "#!/bin/sh\necho OLD2\n"],
      [".local/bin/openark", "#!/bin/sh\necho NEW5\n", "#!/bin/sh\necho OLD5\n"],
      [".codex/hooks.json", '{"v":"new3"}\n', '{"v":"old3"}\n'],
      [".codex/AGENTS.md", "# AGENTS NEW\n", "# AGENTS OLD\n"],
      [".claude/settings.json", '{"v":"new4"}\n', '{"v":"old4"}\n'],
      [".claude/CLAUDE.md", "# CLAUDE NEW\n", "# CLAUDE OLD\n"],
    ];
    const executables = new Set([
      ".blood/bin/blood",
      ".local/bin/agent-guard",
      ".local/bin/openark",
    ]);
    const oldEpochSeconds = 1_797_724_800; // 2026-12-20T00:00:00Z
    for (const [rel, serverBody, staleBoxBody] of critical) {
      const serverFile = NodePath.join(home, rel);
      const boxFile = NodePath.join(boxHome, rel);
      const serverMode = executables.has(rel) ? { mode: 0o755 } : undefined;
      const boxMode = executables.has(rel) ? { mode: 0o644 } : undefined;
      NodeFS.writeFileSync(serverFile, serverBody, serverMode);
      NodeFS.writeFileSync(boxFile, staleBoxBody, boxMode);
      // Same size and identical old mtime, both older than imageTime.
      NodeFS.utimesSync(serverFile, oldEpochSeconds, oldEpochSeconds);
      NodeFS.utimesSync(boxFile, oldEpochSeconds, oldEpochSeconds);
    }
    // Fake ssh that rewrites destination home to boxHome so rsync copies server home -> boxHome.
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
      { mode: 0o755 },
    );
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
    const control = NodePath.join(boxHome, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(control, "bin/plain"), '#!/bin/sh\nexec "$@"\n', {
      mode: 0o755,
    });
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        // Image is NEWER than the files' timestamps, and files have same size + mtime on both sides.
        imageTime: 1_798_416_000_000, // 2026-12-28T00:00:00Z
        stateDir: NodePath.join(dir, "state"),
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    await box.homeReady;
    for (const [rel, serverBody] of critical) {
      const boxFile = NodePath.join(boxHome, rel);
      NodeAssert.equal(
        NodeFS.readFileSync(boxFile, "utf8"),
        serverBody,
        `${rel} must be verified by content on first connect`,
      );
      if (executables.has(rel)) {
        NodeAssert.equal(
          NodeFS.statSync(boxFile).mode & 0o777,
          0o755,
          `${rel} must preserve executable mode 0755`,
        );
      }
    }
  },
);

NodeTest.it("extracts only the active thread's Antigravity generated output files", () => {
  const profile = "/srv/t3/.t3/userdata/providers/antigravity/abc";
  const step = `${profile}/antigravity-acp/brain/conv-1/.system_generated/steps/4/output.txt`;
  const task = `${profile}/antigravity-acp/brain/conv-1/.system_generated/tasks/t1.log`;
  const other = `${profile}/antigravity-acp/brain/conv-2/.system_generated/steps/1/output.txt`;
  const token = `${profile}/antigravity-acp/acp_token.json`;
  const escape = `${profile}/antigravity-acp/brain/conv-1/.system_generated/steps/../../acp_token.json`;
  const first = antigravityOutputFiles(
    ["-c", `cat '${step}' "${task}" ${token} ${escape}`],
    profile,
    undefined,
  );
  NodeAssert.equal(first.convId, "conv-1");
  NodeAssert.deepEqual(first.files, [step, task]);
  const second = antigravityOutputFiles(["-c", `cat '${other}'`], profile, first.convId);
  NodeAssert.deepEqual(second.files, []);
});

NodeTest.it(
  "syncCheckout does not mark a touched box as untouched",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-sync-checkout-"));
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
    const { prepare } = box as unknown as { prepare: string };
    NodeChildProcess.execFileSync("sh", ["-c", prepare]);
    NodeFS.writeFileSync(`${control}/bin/plain`, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    box.claim({ threadId: "one", threadDir: NodePath.join(dir, "thread") });
    (box as unknown as { untouched: boolean }).untouched = false;
    await box.syncCheckout(root, false);
    const { untouched } = box as unknown as { untouched: boolean };
    NodeAssert.equal(untouched, false, "syncCheckout alone must not mark a touched box untouched");
  },
);

NodeTest.it("PROBE_MS exceeds ssh ConnectTimeout so handshakes are not killed prematurely", () => {
  NodeAssert.ok(
    PROBE_MS > PROBE_CONNECT_TIMEOUT_SECONDS * 1000,
    `PROBE_MS (${PROBE_MS}) must exceed ConnectTimeout (${PROBE_CONNECT_TIMEOUT_SECONDS * 1000})`,
  );
});

NodeTest.it(
  "probe({ closeOnFailure: false }) leaves a live shared connection open when ssh probe fails",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-probe-"));
    const home = NodePath.join(dir, "home");
    const bin = NodePath.join(dir, "bin");
    NodeFS.mkdirSync(home, { recursive: true });
    NodeFS.mkdirSync(bin, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
case "$*" in *oom_kill*) exit 255 ;; esac
exec sh -c "$*"
`,
      { mode: 0o755 },
    );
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
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    NodeAssert.equal(box.alive, true);
    NodeAssert.equal(await box.probe({ closeOnFailure: false }), null);
    NodeAssert.equal(box.alive, true, "slow/failed probe must not kill active shared connection");
    NodeAssert.equal(await box.probe(), null);
    NodeAssert.equal(box.alive, false, "default probe closes dead connection");
  },
);

NodeTest.it(
  "syncs compute-pool/land/blood/configs and propagates host deletions of managed files",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-managed-"));
    const home = NodePath.join(dir, "home");
    const boxHome = NodePath.join(dir, "box-home");
    const bin = NodePath.join(dir, "bin");
    for (const folder of [
      NodePath.join(home, ".blood/default"),
      NodePath.join(home, ".local/bin/compute-pool/tools"),
      NodePath.join(home, ".codex"),
      NodePath.join(home, ".config/opencode"),
      NodePath.join(boxHome, ".blood/default"),
      NodePath.join(boxHome, ".local/bin"),
      NodePath.join(boxHome, ".codex"),
      NodePath.join(boxHome, ".config/opencode"),
      NodePath.join(boxHome, ".claude"),
      bin,
    ]) {
      NodeFS.mkdirSync(folder, { recursive: true });
    }
    const oldEpoch = 1_797_724_800;
    const files: ReadonlyArray<readonly [string, string, number]> = [
      [".blood/default/blood", "#!/bin/sh\necho BLOOD-NEW\n", 0o755],
      [".local/bin/land", "#!/bin/sh\necho LAND-NEW\n", 0o755],
      [".local/bin/compute-pool/tools/compute.mjs", "#!/usr/bin/env node\n", 0o755],
      [".codex/config.toml", 'model = "new"\n', 0o644],
      [".config/opencode/opencode.jsonc", '{"new":true}\n', 0o644],
    ];
    for (const [rel, body, mode] of files) {
      const src = NodePath.join(home, rel);
      const dst = NodePath.join(boxHome, rel);
      NodeFS.mkdirSync(NodePath.dirname(dst), { recursive: true });
      NodeFS.writeFileSync(src, body, { mode });
      NodeFS.writeFileSync(dst, body.replace(/new|NEW/g, "old"), { mode: 0o644 });
      NodeFS.utimesSync(src, oldEpoch, oldEpoch);
      NodeFS.utimesSync(dst, oldEpoch, oldEpoch);
    }
    NodeFS.symlinkSync("compute-pool/tools/compute.mjs", NodePath.join(home, ".local/bin/compute"));
    // Stale managed file that was deleted on the host must be deleted in the box.
    NodeFS.writeFileSync(NodePath.join(boxHome, ".claude/CLAUDE.md"), "stale");
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
      { mode: 0o755 },
    );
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
    const control = NodePath.join(boxHome, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(control, "bin/plain"), '#!/bin/sh\nexec "$@"\n', {
      mode: 0o755,
    });
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        imageTime: 1_798_416_000_000,
        stateDir: NodePath.join(dir, "state"),
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    await box.homeReady;
    for (const [rel, body] of files) {
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(boxHome, rel), "utf8"),
        body,
        `${rel} must be synced and verified`,
      );
    }
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(boxHome, ".local/bin/compute")),
      true,
      "compute symlink must resolve inside box",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(boxHome, ".claude/CLAUDE.md")),
      false,
      "host deletion of managed config file must propagate to box",
    );
  },
);

NodeTest.it("changedSince prunes nested .blood caches but keeps root .blood programs", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-changed-"));
  const home = NodePath.join(dir, "home");
  const nested = NodePath.join(home, ".local/bin/compute-pool/.blood/cache");
  const rootProgram = NodePath.join(home, ".blood/bin/blood");
  const normal = NodePath.join(home, ".local/bin/land");
  for (const folder of [
    NodePath.dirname(nested),
    NodePath.dirname(rootProgram),
    NodePath.dirname(normal),
  ]) {
    NodeFS.mkdirSync(folder, { recursive: true });
  }
  for (const file of [nested, rootProgram, normal]) NodeFS.writeFileSync(file, "x");
  const programs = await changedSince(home, [".local/bin"], 0);
  NodeAssert.deepEqual(programs, [".local/bin/land"]);
  const blood = await changedSince(home, [".blood/bin"], 0);
  NodeAssert.deepEqual(blood, [".blood/bin/blood"]);
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

NodeTest.it(
  "first connect skips nested .blood caches and keeps hardlinked programs",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-nested-blood-"));
    const home = NodePath.join(dir, "home");
    const boxHome = NodePath.join(dir, "box-home");
    const bin = NodePath.join(dir, "bin");
    const tool = NodePath.join(home, ".local/bin/compute-pool/tools/tool.mjs");
    const nested = NodePath.join(home, ".local/bin/compute-pool/.blood/cache.bin");
    const rootBlood = NodePath.join(home, ".blood/bin/blood");
    const profiler = NodePath.join(home, ".blood/prof/libprof.so");
    const shimDir = NodePath.join(home, ".local/bin/compute-pool/tools");
    const shims = Array.from({ length: 18 }, (_, index) => NodePath.join(shimDir, `shim-${index}`));
    for (const folder of [
      NodePath.dirname(tool),
      NodePath.dirname(nested),
      NodePath.dirname(rootBlood),
      NodePath.dirname(profiler),
      NodePath.join(boxHome, ".local/bin"),
      bin,
    ]) {
      NodeFS.mkdirSync(folder, { recursive: true });
    }
    NodeFS.writeFileSync(tool, "export const tool = true;\n", { mode: 0o755 });
    NodeFS.writeFileSync(nested, "large compiler cache");
    NodeFS.writeFileSync(rootBlood, "#!/bin/sh\necho blood\n", { mode: 0o755 });
    NodeFS.writeFileSync(profiler, "profiler");
    NodeFS.writeFileSync(shims[0]!, Buffer.alloc(4096, 7));
    for (const shim of shims.slice(1)) NodeFS.linkSync(shims[0]!, shim);
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
      { mode: 0o755 },
    );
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
    const control = NodePath.join(boxHome, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(control, "bin/plain"), '#!/bin/sh\nexec "$@"\n', {
      mode: 0o755,
    });
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        // Future image time: changedSince selects nothing, so the verified first-connect rsync does the work.
        imageTime: 4_102_444_800_000, // 2100-01-01: only verified first-connect paths sync
        stateDir: NodePath.join(dir, "state"),
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    await box.homeReady;
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxHome, ".local/bin/compute-pool/tools/tool.mjs"), "utf8"),
      "export const tool = true;\n",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(boxHome, ".local/bin/compute-pool/.blood")),
      false,
      "nested .blood cache must not be sent",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxHome, ".blood/bin/blood"), "utf8"),
      "#!/bin/sh\necho blood\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxHome, ".blood/prof/libprof.so"), "utf8"),
      "profiler",
    );
    const inodes = shims.map(
      (shim) => NodeFS.statSync(NodePath.join(boxHome, NodePath.relative(home, shim))).ino,
    );
    NodeAssert.equal(new Set(inodes).size, 1, "all hardlinked shims keep one inode");
    NodeAssert.equal(
      NodeFS.statSync(NodePath.join(boxHome, NodePath.relative(home, shims[0]!))).nlink,
      shims.length,
    );
  },
);

NodeTest.it(
  "snapshot-style relative program sync excludes nested .blood and preserves hardlinks",
  { skip: !has("rsync") },
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-snapshot-blood-"));
    const home = NodePath.join(dir, "home");
    const dest = NodePath.join(dir, "dest");
    const toolDir = NodePath.join(home, ".local/bin/compute-pool/tools");
    const rootBloodDir = NodePath.join(home, ".blood/bin");
    NodeFS.mkdirSync(NodePath.join(home, ".local/bin/compute-pool/.blood"), { recursive: true });
    NodeFS.mkdirSync(toolDir, { recursive: true });
    NodeFS.mkdirSync(rootBloodDir, { recursive: true });
    NodeFS.mkdirSync(dest, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, ".local/bin/compute-pool/.blood/cache"), "cache");
    NodeFS.writeFileSync(NodePath.join(toolDir, "tool"), "tool");
    NodeFS.writeFileSync(NodePath.join(rootBloodDir, "blood"), "blood");
    const shimA = NodePath.join(toolDir, "shim-a");
    const shimB = NodePath.join(toolDir, "shim-b");
    NodeFS.writeFileSync(shimA, "shim");
    NodeFS.linkSync(shimA, shimB);
    for (const rel of [".local/bin", ".blood/bin"]) {
      NodeChildProcess.execFileSync("rsync", [
        "-a",
        "--relative",
        ...PROGRAM_RSYNC_FLAGS,
        `${home}/./${rel}/`,
        `${dest}/`,
      ]);
    }
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(dest, ".local/bin/compute-pool/tools/tool"), "utf8"),
      "tool",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(dest, ".local/bin/compute-pool/.blood")),
      false,
    );
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dest, ".blood/bin/blood"), "utf8"), "blood");
    NodeAssert.equal(
      NodeFS.statSync(NodePath.join(dest, ".local/bin/compute-pool/tools/shim-a")).ino,
      NodeFS.statSync(NodePath.join(dest, ".local/bin/compute-pool/tools/shim-b")).ino,
    );
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

interface BloodSeedInput {
  readonly boxToolchain?: "missing" | "matching" | "custom";
  readonly metadataSha?: string | null;
  readonly metadataRepo?: string | null;
  readonly curlFail?: boolean;
  readonly archiveLayout?: "flat" | "wrapped";
  readonly archiveCanary?: boolean;
  readonly serverExtra?: boolean;
}

const BLOOD_SERVER_BODY = "#!/bin/sh\necho 0.0.28\n" + "x".repeat(64 * 1024);

async function bloodSeedFixture(input: BloodSeedInput = {}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-blood-seed-"));
  const home = NodePath.join(dir, "home");
  const boxHome = NodePath.join(dir, "box-home");
  const bin = NodePath.join(dir, "bin");
  const toolchain = NodePath.join(home, ".blood/toolchains/v0.0.28");
  const boxToolchain = NodePath.join(boxHome, ".blood/toolchains/v0.0.28");
  for (const folder of [
    NodePath.join(home, ".blood/bin"),
    NodePath.join(toolchain, "std-store"),
    NodePath.join(boxHome, ".blood/bin"),
    NodePath.join(boxHome, ".blood/toolchains/v0.0.21"),
    NodePath.join(boxHome, ".t3box/bin"),
    bin,
  ]) {
    NodeFS.mkdirSync(folder, { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(home, ".blood/bin/blood"), "#!/bin/sh\necho launcher\n", {
    mode: 0o755,
  });
  NodeFS.writeFileSync(NodePath.join(toolchain, "blood"), BLOOD_SERVER_BODY, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(toolchain, "std-store/sysroot.k2"), "std 0.0.28\n");
  if (input.serverExtra) {
    NodeFS.writeFileSync(NodePath.join(toolchain, "server-extra.txt"), "from server\n");
  }
  const archiveSource = NodePath.join(dir, "archive-source");
  NodeFS.mkdirSync(NodePath.join(archiveSource, "std-store"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(archiveSource, "blood"), BLOOD_SERVER_BODY, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(archiveSource, "std-store/sysroot.k2"), "std 0.0.28\n");
  if (input.archiveCanary) NodeFS.writeFileSync(NodePath.join(archiveSource, "canary.txt"), "bad");
  const tarArgs = ["-czf"];
  const tarball = NodePath.join(dir, "archive.tar.gz");
  tarArgs.push(tarball);
  if (input.archiveLayout === "wrapped") {
    const wrapped = NodePath.join(dir, "wrapped");
    NodeFS.mkdirSync(wrapped, { recursive: true });
    NodeFS.renameSync(archiveSource, NodePath.join(wrapped, "blood-0.0.28-linux-x86_64"));
    tarArgs.push("-C", wrapped, "blood-0.0.28-linux-x86_64");
  } else {
    tarArgs.push("-C", archiveSource, ".");
  }
  NodeChildProcess.execFileSync("tar", tarArgs);
  const sha =
    input.metadataSha === undefined
      ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(tarball)).digest("hex")
      : input.metadataSha;
  if (sha !== null) NodeFS.writeFileSync(NodePath.join(toolchain, ".archive-sha256"), `${sha}\n`);
  const repo = input.metadataRepo === undefined ? "anomalyco/blood" : input.metadataRepo;
  if (repo !== null) NodeFS.writeFileSync(NodePath.join(toolchain, ".source-repo"), `${repo}\n`);
  NodeFS.symlinkSync("toolchains/v0.0.28", NodePath.join(home, ".blood/default"));
  const boxDefault = NodePath.join(boxHome, ".blood/default");
  if (input.boxToolchain === "matching") {
    NodeFS.mkdirSync(boxToolchain, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(boxToolchain, "blood"), BLOOD_SERVER_BODY, { mode: 0o755 });
    NodeFS.mkdirSync(NodePath.join(boxToolchain, "std-store"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(boxToolchain, "std-store/sysroot.k2"), "std 0.0.28\n");
    NodeFS.symlinkSync("toolchains/v0.0.28", boxDefault);
  } else {
    NodeFS.symlinkSync("toolchains/v0.0.21", boxDefault);
    if (input.boxToolchain === "custom") {
      NodeFS.mkdirSync(boxToolchain, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(boxToolchain, "blood"), "#!/bin/sh\necho old\n");
      NodeFS.writeFileSync(NodePath.join(boxToolchain, "custom.txt"), "custom\n");
    }
  }
  NodeFS.writeFileSync(NodePath.join(boxHome, ".t3box/bin/plain"), '#!/bin/sh\nexec "$@"\n', {
    mode: 0o755,
  });
  const curlLog = NodePath.join(dir, "curl.log");
  NodeFS.writeFileSync(
    NodePath.join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${curlLog}'
${input.curlFail ? "exit 22" : ""}
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
[ -n "$out" ] || exit 2
cp '${tarball}' "$out"
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(bin, "ssh"),
    `#!/bin/bash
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
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
    { mode: 0o755 },
  );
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
      imageTime: 1_700_000_000_000,
      stateDir: NodePath.join(dir, "state"),
      attachmentsDir: NodePath.join(dir, "attachments"),
      keyFile,
      loopbackPorts: [],
      gateway,
      keyFiles: [],
      saved: true,
    },
    async () => {},
  );
  const cleanup = () => {
    box.close();
    process.env.PATH = path;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, home, boxHome, toolchain, boxToolchain, curlLog, box, cleanup };
}

function stagingLeftovers(toolchains: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(toolchains).filter((name) => name.startsWith(".seed."));
}

NodeTest.it(
  "downloads a missing official Blood toolchain directly before checksum rsync and keeps the symlink",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({ archiveLayout: "wrapped", serverExtra: true });
    test.after(f.cleanup);
    await f.box.homeReady;
    const boxToolchain = f.boxToolchain;
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxToolchain, "std-store/sysroot.k2"), "utf8"),
      "std 0.0.28\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxToolchain, "server-extra.txt"), "utf8"),
      "from server\n",
      "authoritative checksum rsync still runs after seeding",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(boxToolchain, ".archive-sha256"), "utf8").trim(),
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(NodePath.join(f.dir, "archive.tar.gz")))
        .digest("hex"),
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(f.boxHome, ".blood/toolchains/v0.0.28/.source-repo"),
        "utf8",
      ).trim(),
      "anomalyco/blood",
    );
    NodeAssert.equal(
      NodeFS.readlinkSync(NodePath.join(f.boxHome, ".blood/default")),
      "toolchains/v0.0.28",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(f.boxHome, ".blood/toolchains/v0.0.21")),
      true,
    );
    NodeAssert.deepEqual(stagingLeftovers(NodePath.join(f.boxHome, ".blood/toolchains")), []);
    const calls = NodeFS.readFileSync(f.curlLog, "utf8").trim().split("\n");
    NodeAssert.equal(calls.length, 1);
    NodeAssert.match(
      calls[0]!,
      /https:\/\/github\.com\/anomalyco\/blood\/releases\/download\/v0\.0\.28\/blood-0\.0\.28-linux-x86_64\.tar\.gz/,
    );
    NodeAssert.doesNotMatch(calls[0]!, /--user|--netrc|Authorization|\/\/.*@/);
  },
);

NodeTest.it(
  "rejects a Blood archive with a bad hash before extracting and falls back to rsync",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({
      metadataSha: "0".repeat(64),
      archiveCanary: true,
      curlFail: false,
    });
    test.after(f.cleanup);
    await f.box.homeReady;
    NodeAssert.equal(
      NodeFS.readFileSync(f.curlLog, "utf8").includes("blood-0.0.28-linux-x86_64.tar.gz"),
      true,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
      "normal rsync still brings the toolchain",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(f.boxToolchain, "canary.txt")),
      false,
      "archive must not be extracted when its hash differs",
    );
    NodeAssert.deepEqual(stagingLeftovers(NodePath.join(f.boxHome, ".blood/toolchains")), []);
  },
);

NodeTest.it(
  "skips the Blood download when the toolchain is already present",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({ boxToolchain: "matching" });
    test.after(f.cleanup);
    await f.box.homeReady;
    NodeAssert.equal(NodeFS.existsSync(f.curlLog), false, "no download needed");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
    );
  },
);

NodeTest.it(
  "preserves an existing custom Blood install instead of downloading over it",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({ boxToolchain: "custom" });
    test.after(f.cleanup);
    await f.box.homeReady;
    NodeAssert.equal(NodeFS.existsSync(f.curlLog), false, "existing install is not replaced");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "custom.txt"), "utf8"),
      "custom\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
    );
    NodeAssert.equal(
      NodeFS.readlinkSync(NodePath.join(f.boxHome, ".blood/default")),
      "toolchains/v0.0.28",
    );
  },
);

NodeTest.it(
  "falls back to rsync when the Blood download is offline",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({ curlFail: true, archiveCanary: true });
    test.after(f.cleanup);
    await f.box.homeReady;
    NodeAssert.equal(NodeFS.existsSync(f.curlLog), true);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.boxToolchain, "canary.txt")), false);
    NodeAssert.deepEqual(stagingLeftovers(NodePath.join(f.boxHome, ".blood/toolchains")), []);
  },
);

NodeTest.it(
  "ignores Blood toolchains without trusted official metadata",
  { skip: !has("rsync") },
  async (test) => {
    const f = await bloodSeedFixture({ metadataRepo: "someone/fork", metadataSha: null });
    test.after(f.cleanup);
    await f.box.homeReady;
    NodeAssert.equal(NodeFS.existsSync(f.curlLog), false, "invalid metadata never downloads");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(f.boxToolchain, "blood"), "utf8"),
      BLOOD_SERVER_BODY,
    );
  },
);

NodeTest.it(
  "syncs a matching Blood toolchain with a default symlink and invalidates legacy home stamps",
  { skip: !has("rsync") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-blood-"));
    const home = NodePath.join(dir, "home");
    const boxHome = NodePath.join(dir, "box-home");
    const bin = NodePath.join(dir, "bin");
    for (const folder of [
      NodePath.join(home, ".blood/bin"),
      NodePath.join(home, ".blood/toolchains/v0.0.28/std-store"),
      NodePath.join(boxHome, ".blood/bin"),
      NodePath.join(boxHome, ".blood/toolchains/v0.0.21"),
      bin,
    ]) {
      NodeFS.mkdirSync(folder, { recursive: true });
    }
    NodeFS.writeFileSync(NodePath.join(home, ".blood/bin/blood"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      NodePath.join(home, ".blood/toolchains/v0.0.28/blood"),
      "#!/bin/sh\necho 0.0.28\n",
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(home, ".blood/toolchains/v0.0.28/std-store/sysroot.k2"),
      "std 0.0.28\n",
    );
    NodeFS.symlinkSync("toolchains/v0.0.28", NodePath.join(home, ".blood/default"));
    // The old image has an older default and only its matching toolchain.
    NodeFS.writeFileSync(NodePath.join(boxHome, ".blood/toolchains/v0.0.21/blood"), "old\n", {
      mode: 0o755,
    });
    NodeFS.symlinkSync("toolchains/v0.0.21", NodePath.join(boxHome, ".blood/default"));
    const stateDir = NodePath.join(dir, "state");
    NodeFS.mkdirSync(stateDir, { recursive: true });
    // Legacy stamps were written after programs synced, so they can be newer than the new toolchain.
    const legacyStamp = "1800000000000";
    NodeFS.writeFileSync(NodePath.join(stateDir, "home"), legacyStamp);
    NodeFS.writeFileSync(NodePath.join(stateDir, "home-settings"), legacyStamp);
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
      { mode: 0o755 },
    );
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
    const control = NodePath.join(boxHome, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(control, "bin/plain"), '#!/bin/sh\nexec "$@"\n', {
      mode: 0o755,
    });
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        imageTime: 1_700_000_000_000,
        stateDir,
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = path;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    await box.homeReady;
    const defaultLink = NodePath.join(boxHome, ".blood/default");
    NodeAssert.equal(NodeFS.lstatSync(defaultLink).isSymbolicLink(), true);
    NodeAssert.equal(NodeFS.readlinkSync(defaultLink), "toolchains/v0.0.28");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(defaultLink, "blood"), "utf8"),
      "#!/bin/sh\necho 0.0.28\n",
      "the default symlink must resolve to the synced toolchain",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(boxHome, ".blood/toolchains/v0.0.28/std-store/sysroot.k2"),
        "utf8",
      ),
      "std 0.0.28\n",
      "the matching toolchain and std-store must reach the box",
    );
    NodeAssert.match(NodeFS.readFileSync(NodePath.join(stateDir, "home"), "utf8"), /^\d+:\d+$/);
  },
);

NodeTest.it(
  "restores OpenCode DB only on OpenCode start and preserves backups without overwriting newer live state",
  { skip: !has("rsync") || !has("sqlite3") },
  async (test) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-opencode-lazy-"));
    const home = NodePath.join(dir, "home");
    const boxHome = NodePath.join(dir, "box-home");
    const cwd = NodePath.join(home, "work");
    const threadDir = NodePath.join(dir, "thread");
    const stateDir = NodePath.join(dir, "state");
    const bin = NodePath.join(dir, "bin");
    const sshLog = NodePath.join(dir, "ssh.log");
    for (const folder of [home, boxHome, cwd, threadDir, stateDir, bin]) {
      NodeFS.mkdirSync(folder, { recursive: true });
    }
    const savedDb = NodePath.join(threadDir, "opencode.db");
    const liveDb = NodePath.join(boxHome, ".local/share/opencode/opencode.db");
    NodeChildProcess.execFileSync("sqlite3", [
      savedDb,
      "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('sentinel-saved');",
    ]);
    NodeFS.writeFileSync(
      NodePath.join(bin, "ssh"),
      `#!/bin/bash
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
printf '%s\\n' "$*" >> ${JSON.stringify(sshLog)}
cmd=$(printf '%s' "$*" | sed "s|${home}|${boxHome}|g")
exec sh -c "$cmd"
`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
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
    const control = NodePath.join(boxHome, ".t3box");
    NodeFS.mkdirSync(NodePath.join(control, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(control, "helper.mjs"), BOX_HELPER);
    NodeFS.writeFileSync(NodePath.join(control, "bin/plain"), '#!/bin/sh\nexec "$@"\n', {
      mode: 0o755,
    });
    const box = await BoxConnection.open(
      {
        address: { machineId: "m1", host: "none", port: 1, token: "none" },
        home,
        imageTime: 4_102_444_800_000,
        stateDir,
        attachmentsDir: NodePath.join(dir, "attachments"),
        keyFile,
        loopbackPorts: [],
        gateway,
        keyFiles: [],
        // Avoid calling takeOver() against local processes during the test.
        saved: true,
      },
      async () => {},
    );
    test.after(() => {
      box.close();
      process.env.PATH = savedPath;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    });
    box.claim({ threadId: "t1", threadDir });

    const readRows = (db: string) =>
      NodeChildProcess.execFileSync("sqlite3", [db, "SELECT v FROM t ORDER BY v;"], {
        encoding: "utf8",
      }).trim();
    const openCodeCommands = () =>
      NodeFS.existsSync(sshLog)
        ? NodeFS.readFileSync(sshLog, "utf8")
            .split("\n")
            .filter(
              (line) => line.includes("opencode.db") || line.includes(".local/share/opencode"),
            )
        : [];

    // Fresh non-OpenCode start: zero DB transfers even with a saved sentinel DB present.
    await box.save(cwd, false);
    NodeAssert.equal(NodeFS.existsSync(liveDb), false);
    NodeAssert.deepEqual(openCodeCommands(), []);

    // Later OpenCode start on the same box (including concurrent calls) restores exact sentinel DB once.
    await Promise.all([
      box.save(cwd, false, { restoreOpenCode: true }),
      box.restoreOpenCode(threadDir),
    ]);
    NodeAssert.equal(NodeFS.existsSync(liveDb), true);
    NodeAssert.equal(readRows(liveDb), "sentinel-saved");
    const restoreCalls = openCodeCommands().filter((line) => line.includes("mkdir -p"));
    NodeAssert.equal(
      restoreCalls.length,
      1,
      "concurrent restore calls must serialize to one transfer",
    );

    // Advance live DB in the box (simulating a running OpenCode session); a subsequent
    // OpenCode restore request must NOT overwrite newer live state, and backup preserves it.
    NodeChildProcess.execFileSync("sqlite3", [liveDb, "INSERT INTO t VALUES ('live-newer');"]);
    (box as unknown as { untouched: boolean }).untouched = false;
    await box.save(cwd, false, { restoreOpenCode: true });
    NodeAssert.equal(readRows(liveDb), "live-newer\nsentinel-saved");

    // Backup from box preserves the newer live state in threadDir across provider switch / retirement.
    NodeAssert.equal(readRows(savedDb), "live-newer\nsentinel-saved");
  },
);
