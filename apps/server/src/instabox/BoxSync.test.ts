// oxlint-disable effecttsgo/node-builtin-import -- drives real git checkouts in temp dirs through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { BOX_LAUNCH_SCRIPT } from "./BoxConnection.ts";
import { BoxCheckoutSync, runProcess } from "./BoxSync.ts";

const has = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(command, args, { stdio: "ignore" }).status === 0;
// The box has the same absolute paths, so a private mount namespace plays the box. Ubuntu lets only
// root make one, so there it goes through passwordless sudo and back to this user.
const { uid, gid } = NodeOS.userInfo();
const namespace = has("unshare", "-rm", "true")
  ? { enter: "unshare -rm", leave: "" }
  : has("sudo", "-n", "unshare", "-m", "true")
    ? {
        enter: "sudo -n unshare -m",
        leave: `setpriv --reuid ${uid} --regid ${gid} --clear-groups env HOME="${NodeOS.homedir()}" PATH="${process.env.PATH}"`,
      }
    : null;
const canMount = namespace !== null && has("rsync", "--version");

NodeTest.it(
  "passes every argument to the box unchanged",
  { skip: !has("sh", "-c", "true") },
  () => {
    const args = ["", "it's", "two\nlines\n", '$HOME "q" \\n `x`', "é", "'"];
    const out = NodeChildProcess.execFileSync("sh", [
      "-c",
      BOX_LAUNCH_SCRIPT,
      "t",
      "exec",
      "2",
      "sh",
      "-c",
      process.execPath,
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      "--",
      ...args,
    ]);
    NodeAssert.deepEqual(JSON.parse(out.toString()), args);
  },
);

const identity = "git config user.name t && git config user.email t@t";

/** A box whose `work` folder is another folder at the same path. */
function fakeBox() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-sync-"));
  const work = NodePath.join(dir, "work");
  const boxWork = NodePath.join(dir, "box-work");
  const boxState = NodePath.join(dir, "box-state");
  for (const folder of [work, boxWork, boxState]) NodeFS.mkdirSync(folder);
  // Runs one script in the box; rsync calls it as: shell <host> <words of the remote command>.
  const shell = NodePath.join(dir, "shell");
  NodeFS.writeFileSync(
    shell,
    `#!/bin/sh
shift
exec ${namespace?.enter} sh -c 'mount --bind "${boxWork}" "${work}"; exec "$@"' b ${namespace?.leave} sh -c "$*"
`,
    { mode: 0o755 },
  );
  const command = (script: string) =>
    [shell, ["box", script]] as readonly [string, ReadonlyArray<string>];
  const sync = new BoxCheckoutSync({
    link: {
      command,
      run: (script, stdin) => runProcess(...command(script), stdin),
      remoteShell: shell,
      host: "box",
      stateDir: boxState,
    },
    stateDir: NodePath.join(dir, "server-state"),
    machine: "m1",
  });
  NodeFS.copyFileSync(
    NodePath.join(dir, "server-state/helper.mjs"),
    NodePath.join(boxState, "helper.mjs"),
  );
  const sh = (cwd: string) => (script: string) =>
    NodeChildProcess.execFileSync("sh", ["-c", script], { cwd, encoding: "utf8" }).trim();
  return { dir, work, sync, command, sh };
}

NodeTest.it(
  "carries work both ways and never loses the server's",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const root = NodePath.join(work, "repo");
    NodeFS.mkdirSync(root);
    const inBox = async (script: string) =>
      (await runProcess(...command(`cd '${root}' && ${script}`))).toString("utf8").trim();
    const here = sh(root);
    here(
      `git init -q -b main && ${identity} && echo one > a && echo keep > b && git add . && git commit -qm one`,
    );
    here("echo clean > same && echo gone > lost && git add . && git commit -qm more && rm lost");
    here("echo dirty >> a && echo new > untracked && echo staged > staged && git add staged");

    await sync.sync(root);
    NodeAssert.equal(
      await inBox("cat a untracked; git status --short"),
      here("cat a untracked; git status --short"),
    );

    await inBox(
      "git checkout -qb feature && git add -A && git commit -qm two && rm b && echo box > c",
    );
    await sync.sync(root);
    NodeAssert.equal(here("git rev-parse HEAD"), await inBox("git rev-parse HEAD"));
    NodeAssert.equal(here("git branch --show-current"), "feature");
    NodeAssert.equal(here("git status --short"), "D b\n?? c");
    NodeAssert.equal(here("git fsck --no-dangling 2>&1"), "");

    // Only this side can differ when nothing ran in the box, so a server edit still arrives.
    NodeAssert.equal((await sync.sync(root, true)).changed, false);
    here("echo later >> same");
    await sync.sync(root, true);
    NodeAssert.equal(await inBox("cat same"), "clean\nlater");
    await inBox("git checkout -q same");
    await sync.sync(root);

    // The same file changes on both sides: the box's stays, the server's is set aside.
    here("echo server > c");
    await inBox("echo longer from the box > c");
    const { notes } = await sync.sync(root);
    NodeAssert.equal(here("cat c"), "longer from the box");
    const kept = NodePath.join(dir, "server-state/kept");
    const [folder] = NodeFS.readdirSync(kept);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(kept, folder!, "c"), "utf8"), "server\n");
    NodeAssert.equal(notes.length, 1);

    // A box that lost the checkout must not empty the server's.
    await runProcess(...command(`rm -rf '${root}'`));
    await NodeAssert.rejects(sync.sync(root), /removed inside the box/);
    NodeAssert.equal(here("cat c"), "longer from the box");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "brings back every project in a folder, and the ones the agent made",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const cwd = NodePath.join(work, "all");
    const inBox = async (script: string) =>
      (await runProcess(...command(`cd '${cwd}' && ${script}`))).toString("utf8").trim();
    const start = `git init -q -b main && ${identity} && echo one > a && git add . && git commit -qm one`;
    for (const name of ["all/p", "all/q", "other"]) {
      NodeFS.mkdirSync(NodePath.join(work, name), { recursive: true });
      sh(NodePath.join(work, name))(start);
    }
    const here = sh(cwd);
    here("echo note > loose && mkdir notes && echo deep > notes/n");
    const save = (untouched = false) => sync.syncFolder(cwd, untouched, [work]);

    await save(true);
    NodeAssert.equal(await inBox("cat loose notes/n p/a q/a"), "note\ndeep\none\none");
    await inBox("echo more >> loose && rm notes/n && echo two > p/a");
    await inBox(
      `git clone -q p made && cd made && ${identity} && echo kept > k && git add k && git commit -qm made && echo loose > l && git config core.fsmonitor /bin/evil`,
    );
    await inBox("git -C q worktree add -q ../q-task && echo edit > q-task/a && echo n > q-task/n");
    await inBox(`git clone -q p ../other && echo mine > ../other/a`);
    NodeAssert.match((await save()).join(), /other, which is not this thread's folder/);
    NodeAssert.equal(
      here("cat loose p/a made/k made/l q-task/a q-task/n"),
      "note\nmore\ntwo\nkept\nloose\nedit\nn",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(cwd, "notes/n")), false);
    NodeAssert.equal(
      here("git -C made log -1 --format=%s; git -C q-task branch --show-current"),
      "made\nq-task",
    );
    NodeAssert.equal(here("git -C q-task status --short"), "M a\n?? n");
    NodeAssert.equal(here("git -C made config --get core.fsmonitor || echo none"), "none");
    NodeAssert.equal(
      here("cat ../other/a; git -C ../other show refs/t3-box/m1/other:a"),
      "one\nmine",
    );
    NodeAssert.deepEqual(await save(), [], "nothing new to say or do");

    // One removed here comes back only when the agent goes on with it.
    here("rm -rf made");
    await save();
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(cwd, "made")), false);
    await inBox("echo again > made/l");
    await save();
    NodeAssert.equal(here("cat made/k made/l"), "kept\nagain");
    await inBox("rm -rf q-task");
    await save();
    NodeAssert.equal(here("cat q-task/a"), "edit");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);
