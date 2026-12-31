// oxlint-disable effecttsgo/node-builtin-import -- drives real git checkouts in temp dirs through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { BOX_LAUNCH_SCRIPT, BOX_PROFILE, boxPath } from "./BoxConnection.ts";
import { PLAIN_VIEW, projectsIn } from "./BoxProjects.ts";
import { runProcess } from "./boxCommands.ts";
import { BoxCheckoutSync, githubOriginPath, planSync } from "./BoxSync.ts";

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
        leave: `setpriv --reuid ${uid} --regid ${gid} --clear-groups env HOME="${NodeOS.homedir()}" PATH="$PATH"`,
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

NodeTest.it("finds the box's own programs in a login shell as in any other", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-home-"));
  const control = NodePath.join(home, ".t3box");
  const blood = NodePath.join(home, ".blood/bin");
  for (const [folder, name] of [
    [NodePath.join(control, "bin"), "gh"],
    [blood, "blood"],
  ] as const) {
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  NodeFS.writeFileSync(NodePath.join(home, ".profile"), BOX_PROFILE);
  const find = (shell: string, how: string) =>
    NodeChildProcess.execFileSync(shell, [how, "command -v gh; command -v blood"], {
      env: { HOME: home, ...boxPath(control, `${blood}:/usr/bin`) },
      encoding: "utf8",
    });
  const own = `${control}/bin/gh\n${blood}/blood\n`;
  for (const shell of ["bash", "sh"]) {
    for (const how of ["-c", "-lc"]) NodeAssert.equal(find(shell, how), own, `${shell} ${how}`);
  }
  NodeFS.rmSync(home, { recursive: true });
});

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
export T3_TEST_SIDE=box
shift
case "$*" in *"rsync --server"*) if [ -x "${dir}/meanwhile" ]; then "${dir}/meanwhile"; fi ;; esac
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
  NodeFS.mkdirSync(NodePath.join(boxState, "bin"));
  NodeFS.writeFileSync(NodePath.join(boxState, "bin/plain"), PLAIN_VIEW, { mode: 0o755 });
  const sh = (cwd: string) => (script: string) =>
    NodeChildProcess.execFileSync("sh", ["-c", script], { cwd, encoding: "utf8" }).trim();
  return { dir, work, boxWork, sync, command, sh };
}

/** Big, incompressible-looking text so git actually stores deltas between versions. */
function deltaText(seed: number, lineCount = 2000): string {
  let state = seed >>> 0;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0).toString(16).padStart(8, "0");
  };
  const lines: Array<string> = [];
  for (let i = 0; i < lineCount; i += 1) {
    lines.push(`line ${i} ${next()}${next()}${next()}${next()}\n`);
  }
  return lines.join("");
}

interface GitCalls {
  readonly log: string;
  readonly wrap: string;
}

/** Wraps git so tests can see server pack output bytes and object counts without changing sync code. */
function gitCalls(dir: string): GitCalls {
  const log = NodePath.join(dir, "git-calls.log");
  const wrap = NodePath.join(dir, "git-wrap");
  NodeFS.mkdirSync(wrap, { recursive: true });
  const real = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  NodeFS.writeFileSync(
    NodePath.join(wrap, "git"),
    `#!/bin/sh
side=server
prev=""
for arg in "$@"; do
  if [ "$prev" = "-C" ] && [ -f "$arg/.git/t3-box-marker" ]; then side=box; fi
  prev="$arg"
done
case "$*" in
  *"pack-objects"*)
    tmp=$(mktemp)
    "${real}" "$@" > "$tmp"
    code=$?
    bytes=$(wc -c < "$tmp" | tr -d ' ')
    objects=0
    if [ "$bytes" -ge 12 ]; then objects=$(od -An -tu4 -j8 -N4 --endian=big "$tmp" | tr -d ' '); fi
    printf '%s pack-objects %s %s\n' "$side" "$bytes" "$objects" >> "${log}"
    cat "$tmp"
    rm -f "$tmp"
    exit "$code"
    ;;
  *" fetch "*)
    printf '%s fetch %s\n' "$side" "$*" >> "${log}"
    exec "${real}" "$@"
    ;;
  *) exec "${real}" "$@" ;;
esac
`,
    { mode: 0o755 },
  );
  return { log, wrap };
}

async function withGitTestEnv<A>(calls: GitCalls, run: () => Promise<A>): Promise<A> {
  const before = process.env.PATH;
  process.env.PATH = `${calls.wrap}:${process.env.PATH ?? ""}`;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
  }
}

function readGitCalls(calls: GitCalls): Array<{ side: string; kind: string; rest: string }> {
  if (!NodeFS.existsSync(calls.log)) return [];
  return NodeFS.readFileSync(calls.log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [side, kind, ...rest] = line.split(" ");
      return { side: side!, kind: kind!, rest: rest.join(" ") };
    });
}

function serverPacks(calls: GitCalls): Array<{ bytes: number; objects: number }> {
  return readGitCalls(calls)
    .filter((entry) => entry.side === "server" && entry.kind === "pack-objects")
    .map((entry) => {
      const [bytes, objects] = entry.rest.split(" ").map(Number);
      return { bytes: bytes!, objects: objects! };
    });
}

async function publicImageFixture(input: {
  readonly shallow?: boolean;
  readonly current?: boolean;
  readonly unpublished?: boolean;
  readonly missingRemote?: boolean;
}) {
  const { dir, work, boxWork, sync, command, sh } = fakeBox();
  const remote = NodePath.join(dir, "remote.git");
  const origin = NodePath.join(dir, "origin");
  NodeFS.mkdirSync(origin);
  const base = sh(origin);
  sh(dir)(`git init -q --bare -b main '${remote}'`);
  base(`git init -q -b main && ${identity}`);
  NodeFS.writeFileSync(NodePath.join(origin, "big.bin"), NodeCrypto.randomBytes(600_000));
  NodeFS.writeFileSync(NodePath.join(origin, "old.txt"), "old\n");
  base(`git add . && git commit -qm A && git push -q '${remote}' main:main`);
  const commitA = base("git rev-parse HEAD");
  const boxRoot = NodePath.join(boxWork, "Projects/OpenARK");
  NodeFS.mkdirSync(boxRoot, { recursive: true });
  if (input.current) {
    NodeFS.writeFileSync(NodePath.join(origin, "new.txt"), "new\n");
    NodeFS.writeFileSync(NodePath.join(origin, "old.txt"), "old\nnew\n");
    base(`git add . && git commit -qm B && git push -q '${remote}' main:main`);
  }
  const imageClone = input.shallow
    ? `git clone -q --depth 1 'file://${remote}' '${boxRoot}'`
    : `git clone -q '${remote}' '${boxRoot}'`;
  sh(dir)(imageClone);
  NodeFS.writeFileSync(NodePath.join(boxRoot, ".git/t3-box-marker"), "box");
  if (!input.current) {
    for (const entry of NodeFS.readdirSync(boxRoot)) {
      if (entry !== ".git")
        NodeFS.rmSync(NodePath.join(boxRoot, entry), { recursive: true, force: true });
    }
    NodeFS.rmSync(NodePath.join(boxRoot, ".git/index"), { force: true });
  } else {
    for (const entry of NodeFS.readdirSync(boxRoot)) {
      if (entry !== ".git")
        NodeFS.rmSync(NodePath.join(boxRoot, entry), { recursive: true, force: true });
    }
    NodeFS.rmSync(NodePath.join(boxRoot, ".git/index"), { force: true });
  }
  let commitB = commitA;
  if (!input.current) {
    NodeFS.writeFileSync(NodePath.join(origin, "new.txt"), "new\n");
    NodeFS.writeFileSync(NodePath.join(origin, "old.txt"), "old\nnew\n");
    base(`git add . && git commit -qm B`);
    commitB = base("git rev-parse HEAD");
    if (!input.unpublished) base(`git push -q '${remote}' main:main`);
  } else {
    commitB = base("git rev-parse HEAD");
  }
  const root = NodePath.join(work, "Projects/OpenARK");
  NodeFS.mkdirSync(NodePath.dirname(root), { recursive: true });
  sh(dir)(
    input.unpublished
      ? `git clone -q '${remote}' '${root}' && git -C '${root}' reset -q --hard '${commitA}'`
      : `git clone -q '${remote}' '${root}'`,
  );
  const rewrite = input.missingRemote
    ? `file://${NodePath.join(dir, "missing.git")}`
    : `file://${remote}`;
  sh(root)(
    `git remote set-url origin 'https://github.com/anomalyco/OpenARK.git' && git config --local 'url.${rewrite}.insteadOf' 'https://github.com/anomalyco/OpenARK.git' && ${identity} && git branch other '${commitA}'`,
  );
  if (input.unpublished) {
    NodeFS.writeFileSync(NodePath.join(root, "new.txt"), "new\n");
    NodeFS.writeFileSync(NodePath.join(root, "old.txt"), "old\nnew\n");
    sh(root)(`git add . && git commit -qm B && git branch -f other '${commitA}'`);
    commitB = sh(root)("git rev-parse HEAD");
  }
  const calls = gitCalls(dir);
  return {
    dir,
    work,
    boxRoot,
    root,
    remote,
    sync,
    command,
    sh,
    calls,
    commitA,
    commitB,
  };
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

    // A box nothing ran in yet only follows, whatever it holds.
    here("echo newest > c && echo n > late");
    await inBox("echo half-copied > c && echo half-copied > a");
    await sync.sync(root, true, undefined, "waiting");
    NodeAssert.equal(await inBox("cat c late a"), here("cat c late a"));
    NodeAssert.equal(here("cat c"), "newest");
    here("echo longer from the box > c");
    await sync.sync(root, true, undefined, "taken");

    // A box that lost the checkout must not empty the server's.
    await runProcess(...command(`rm -rf '${root}'`));
    await NodeAssert.rejects(sync.sync(root), /removed inside the box/);
    NodeAssert.equal(here("cat c"), "longer from the box");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "downloads nothing to learn which of the server's commits a partial clone lacks",
  { skip: !has("git", "--version") },
  () => {
    const { dir, sh } = fakeBox();
    const here = sh(dir);
    here(
      `git init -q -b main origin && cd origin && ${identity} && git config uploadpack.allowFilter true && git config uploadpack.allowAnySHA1InWant true && echo one > a && git add . && git commit -qm one`,
    );
    here(`git clone -q --filter=blob:none "file://${dir}/origin" clone`);
    here(`cd clone && ${identity} && echo mine > b && git add . && git commit -qm mine`);
    here("cd origin && echo two > a && git commit -qam two");
    const root = NodePath.join(dir, "clone");
    const objects = () => here("cd clone && git count-objects -v");
    const before = objects();
    const pack = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(dir, "box-state/helper.mjs"), "pack"],
      {
        input: JSON.stringify({
          root,
          want: [here("git -C clone rev-parse HEAD")],
          have: [here("git -C origin rev-parse HEAD"), here("git -C origin rev-parse HEAD~")],
          index: false,
        }),
      },
    );
    NodeAssert.equal(pack.status, 0, pack.stderr.toString());
    // The commit, its folder and its one new file: what both sides have is left out.
    NodeAssert.equal(pack.stdout.readUInt32BE(8), 3);
    NodeAssert.equal(objects(), before);
  },
);

NodeTest.it(
  "saves the chat's work when another box or a fetch moves a ref meanwhile",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const root = NodePath.join(work, "repo");
    NodeFS.mkdirSync(root);
    const inBox = async (script: string) =>
      (await runProcess(...command(`cd '${root}' && ${script}`))).toString("utf8").trim();
    const here = sh(root);
    const commit = (name: string) => `$(git commit-tree HEAD^{tree} -p HEAD -m ${name})`;
    here(`git init -q -b main && ${identity} && echo one > a && git add . && git commit -qm one`);
    here("git branch other && git update-ref refs/remotes/origin/score HEAD");
    await sync.sync(root);

    // Between the look at both sides and the save, both a fetch and another chat write here.
    await inBox(`git update-ref refs/remotes/origin/score ${commit("box-score")}`);
    await inBox(`git update-ref refs/remotes/origin/mine ${commit("pushed")}`);
    await inBox(`git branch -f other ${commit("box-other")}`);
    await inBox("echo two > a && git commit -qam two && echo loose > b");
    NodeFS.writeFileSync(
      NodePath.join(dir, "meanwhile"),
      `#!/bin/sh
rm "$0"
cd "${root}"
git update-ref refs/remotes/origin/score ${commit("fetched")}
git update-ref refs/heads/other ${commit("server-other")}
`,
      { mode: 0o755 },
    );
    const { notes } = await sync.sync(root);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(dir, "meanwhile")), false, "it ran");
    const subject = (ref: string) => here(`git log -1 --format=%s ${ref}`);
    NodeAssert.equal(here("cat a b"), "two\nloose");
    NodeAssert.deepEqual(["main", "origin/mine", "origin/score", "other"].map(subject), [
      "two",
      "pushed",
      "fetched",
      "server-other",
    ]);
    NodeAssert.equal(subject("refs/t3-box/m1/heads/other"), "box-other");
    NodeAssert.equal(notes.length, 1);

    // The box then follows the fetch, and the next saves have nothing left to settle.
    await sync.sync(root);
    NodeAssert.equal(await inBox("git log -1 --format=%s origin/score"), "fetched");
    NodeAssert.equal((await sync.sync(root)).changed, false);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "brings back loose files and the checkouts the agent made",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const cwd = NodePath.join(work, "all/p");
    const inBox = async (script: string) =>
      (await runProcess(...command(`cd '${cwd}' && ${script}`))).toString("utf8").trim();
    const start = `git init -q -b main && ${identity} && echo one > a && git add . && git commit -qm one`;
    for (const name of ["all/p", "all/q", "other"]) {
      NodeFS.mkdirSync(NodePath.join(work, name), { recursive: true });
      sh(NodePath.join(work, name))(start);
    }
    const here = sh(cwd);
    const save = () => sync.syncFolder(cwd, false, [work]);
    const plain = NodePath.join(work, "plain");
    NodeFS.mkdirSync(NodePath.join(plain, "notes"), { recursive: true });
    sh(plain)("echo note > loose && echo deep > notes/n");
    await sync.syncFolder(plain, true, [work]);

    await save();
    await inBox("cd ../../plain && echo more >> loose && rm notes/n");
    await sync.syncFolder(plain, false, []);
    NodeAssert.equal(sh(plain)("cat loose; ls"), "note\nmore\nloose");
    await inBox("echo two > a");
    await inBox(
      `git clone -q . ../made && cd ../made && ${identity} && echo kept > k && git add k && git commit -qm made && echo loose > l && git config core.fsmonitor /bin/evil`,
    );
    await inBox("git worktree add -q ../p-task && echo edit > ../p-task/a && echo n > ../p-task/n");
    await inBox("git clone -q . ../../other && echo mine > ../../other/a");
    NodeAssert.match((await save()).join(), /other, which is not this thread's folder/);
    NodeAssert.equal(
      here("cat a ../made/k ../made/l ../p-task/a ../p-task/n"),
      "two\nkept\nloose\nedit\nn",
    );
    NodeAssert.equal(here("git -C ../made log -1 --format=%s"), "made");
    NodeAssert.equal(here("git -C ../p-task branch --show-current"), "p-task");
    NodeAssert.equal(here("git -C ../p-task status --short"), "M a\n?? n");
    NodeAssert.equal(here("git -C ../made config --get core.fsmonitor || echo none"), "none");
    NodeAssert.equal(
      here("cat ../../other/a; git -C ../../other show refs/t3-box/m1/other:a"),
      "one\nmine",
    );
    NodeAssert.deepEqual(await save(), [], "nothing new to say or do");
    NodeAssert.deepEqual([...sync.made].map((root) => NodePath.basename(root)).toSorted(), [
      "made",
      "p-task",
    ]);

    // One removed here comes back only when the agent goes on with it.
    here("rm -rf ../made");
    await save();
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(work, "all/made")), false);
    await inBox("echo again > ../made/l");
    await save();
    NodeAssert.equal(here("cat ../made/k ../made/l"), "kept\nagain");
    await inBox("rm -rf ../p-task");
    await save();
    NodeAssert.equal(here("cat ../p-task/a"), "edit");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "keeps a folder of projects the same, but only those of them the box opened",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const inBox = async (script: string) =>
      (await runProcess(...command(`cd '${work}' && ${script}`))).toString("utf8").trim();
    const here = sh(work);
    for (const name of ["p", "group/q", "r"]) {
      NodeFS.mkdirSync(NodePath.join(work, name), { recursive: true });
      const start = `git init -q -b main && ${identity} && echo one > a && git add . && git commit -qm one`;
      sh(NodePath.join(work, name))(start);
    }
    here("echo note > loose");
    const projects = ["p", "r", "group/q"].map((name) => NodePath.join(work, name));
    NodeAssert.deepEqual([...projectsIn(work)].toSorted(), projects.toSorted());
    NodeAssert.deepEqual(projectsIn(projects[0]!), []);

    // As a box shows them before anything opens one: folders nobody may read.
    await inBox("mkdir -p -m 000 p r && mkdir group && mkdir -m 000 group/q");
    const save = (untouched = false) => sync.syncFolder(work, untouched, [work]);
    await save();
    NodeAssert.equal(await inBox("cat loose; stat -c %a p r group/q"), "note\n0\n0\n0");

    await inBox("chmod 755 p");
    await sync.sync(projects[0]!);
    NodeAssert.ok(sync.has(projects[0]!) && !sync.has(projects[1]!));
    await inBox(
      `cd p && echo two-box > a && git commit -qam two && echo n > n && echo more >> ../loose`,
    );
    NodeAssert.deepEqual(await save(), []);
    NodeAssert.equal(
      here("cat loose p/a p/n; git -C p log -1 --format=%s"),
      "note\nmore\ntwo-box\nn\ntwo",
    );
    here("echo later > p/n");
    await save(true);
    NodeAssert.equal(await inBox("cat p/n"), "later", "a change here reaches a box at rest");
    NodeAssert.equal(await inBox("stat -c %a r group/q"), "0\n0");
    NodeAssert.equal(here("cat r/a group/q/a; git -C r status --short"), "one\none");
    NodeAssert.equal(sync.made.size, 0);
    NodeChildProcess.execFileSync("chmod", ["-R", "u+rwx", dir]);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "a box says when something in it changed that a save would carry, and only then",
  { skip: !canMount },
  async (test) => {
    const { dir, work, sync, command, sh } = fakeBox();
    const root = NodePath.join(work, "repo");
    const chats = NodePath.join(work, "chats");
    NodeFS.mkdirSync(root);
    sh(root)(
      `git init -q -b main && ${identity} && printf 'dist/\\nnode_modules/\\n' > .gitignore && mkdir src && echo one > src/a && git add . && git commit -qm one`,
    );
    const inBox = (script: string) => runProcess(...command(`cd '${root}' && ${script}`));
    await sync.sync(root);
    const request = { folders: [work, root], chats: [chats], database: null, everyMs: 100 };
    const [bin, args] = sync.boxCommand("watch", JSON.stringify(request));
    const watcher = NodeChildProcess.spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
    test.after(() => watcher.stdin.end());
    let lines = 0;
    let heard = () => {};
    watcher.stdout.on("data", (chunk: Buffer) => {
      lines += chunk.length;
      heard();
    });
    const word = (within = 600) =>
      new Promise<boolean>((resolve) => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- a real program watches real files, and silence is what is checked.
        const late = setTimeout(() => resolve(false), within);
        heard = () => {
          clearTimeout(late);
          resolve(true);
        };
      });
    const says = async (script: string, within?: number) => {
      const said = word(within);
      await inBox(script);
      return said;
    };
    NodeAssert.ok(await word(5000), "it says when it begins to watch");
    // Once the files are older than a second, git writes down that it looked at them.
    await says("sleep 1.5; git status");
    while (await word());
    NodeAssert.equal(await says("git status; git log -1; cat src/a"), false, "reading");
    const save = word();
    await sync.syncFolder(root, false, [work]);
    NodeAssert.equal(await save, false, "a save that finds nothing");
    // A build may make its folder, which is looked at once.
    await says("mkdir -p dist/x node_modules/y && head -c 30000000 /dev/zero > dist/x/big");
    await word();
    NodeAssert.equal(await says("echo b > node_modules/y/b"), false, "an install");
    for (const [what, script] of [
      ["an edit", "echo two > src/a"],
      ["a new folder", "mkdir -p new/deep"],
      ["a file in it", "echo x > new/deep/x"],
      ["a commit", "git add -A && git commit -qm two"],
      ["a branch", "git update-ref refs/heads/side HEAD"],
      ["another checkout", `git worktree add -q '${work}/tree'`],
      ["an edit in that", `echo three > '${work}/tree/src/a'`],
      ["a chat", `echo '{}' > '${chats}/one.jsonl'`],
    ] as const) {
      NodeAssert.ok(await says(script, 5000), what);
      // Whatever it still had to say about that.
      while (await word());
    }
    const ended = new Promise((resolve) => watcher.on("exit", resolve));
    watcher.stdin.end();
    await ended;
    NodeAssert.ok(lines < 30, `${lines} lines`);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "ignores .blood cache directories and external symlinks without failing rsync with exit 23",
  { skip: !canMount },
  async () => {
    const { dir, work, sync, command, sh } = fakeBox();
    const root = NodePath.join(work, "blood-repo");
    NodeFS.mkdirSync(root, { recursive: true });
    sh(root)(
      `git init -q -b main && ${identity} && printf '.blood/\\n' > .gitignore && echo one > a && git add . && git commit -qm one`,
    );
    // Server has a non-empty directory at .blood/store-main.
    NodeFS.mkdirSync(NodePath.join(root, ".blood/store-main"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, ".blood/store-main/blob"), "server-cache");
    await sync.sync(root);
    // Box creates a symlink at .blood/store-main pointing to an external cache and edits a tracked file.
    await runProcess(
      ...command(
        `cd '${root}' && mkdir -p .blood && ln -s /tmp/blood-cache .blood/store-main && echo two > a`,
      ),
    );
    await sync.sync(root);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(root, "a"), "utf8"), "two\n");
    // Server's .blood/store-main directory was untouched and rsync did not fail with exit 23.
    NodeAssert.ok(NodeFS.lstatSync(NodePath.join(root, ".blood/store-main")).isDirectory());
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it("extracts GitHub owner/repo from HTTPS and SSH remotes only", () => {
  NodeAssert.equal(
    githubOriginPath("https://github.com/Noisemaker111/t3code-custom.git"),
    "Noisemaker111/t3code-custom",
  );
  NodeAssert.equal(
    githubOriginPath("https://x-access-token:tok@github.com/Noisemaker111/OpenARK"),
    "Noisemaker111/OpenARK",
  );
  NodeAssert.equal(
    githubOriginPath("git@github.com:Noisemaker111/mc-hyper.git"),
    "Noisemaker111/mc-hyper",
  );
  NodeAssert.equal(
    githubOriginPath("ssh://git@github.com/Noisemaker111/mc-client-hyper.git"),
    "Noisemaker111/mc-client-hyper",
  );
  NodeAssert.equal(githubOriginPath("https://gitlab.com/org/repo.git"), null);
  NodeAssert.equal(githubOriginPath("/srv/t3/local-repo"), null);
});

NodeTest.it(
  "skips .runs directories in gitignored and plain scans",
  { skip: !has("git", "--version") },
  () => {
    const { dir, work, sh } = fakeBox();
    const repo = NodePath.join(work, "runs-repo");
    const plain = NodePath.join(work, "runs-plain");
    const state = NodePath.join(dir, "scan-state");
    NodeFS.mkdirSync(NodePath.join(repo, ".runs/run-1"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(plain, ".runs/run-2"), { recursive: true });
    sh(repo)(
      `git init -q -b main && ${identity} && printf '.runs/\\n' > .gitignore && echo ok > a && git add . && git commit -qm init`,
    );
    NodeFS.writeFileSync(NodePath.join(repo, ".runs/run-1/log.txt"), "huge");
    NodeFS.writeFileSync(NodePath.join(plain, ".runs/run-2/log.txt"), "huge");
    NodeFS.writeFileSync(NodePath.join(plain, "note.txt"), "keep");
    const helper = NodePath.join(dir, "server-state/helper.mjs");
    const scanRepo = JSON.parse(
      NodeChildProcess.execFileSync(process.execPath, [helper, "scan"], {
        input: JSON.stringify({ root: repo, state: NodePath.join(state, "repo"), plain: false }),
        encoding: "utf8",
      }),
    ) as { changed: Record<string, string>; left: ReadonlyArray<string> };
    NodeAssert.equal(".runs/run-1/log.txt" in scanRepo.changed, false);
    NodeAssert.ok(scanRepo.left.includes(".runs/"));
    const scanPlain = JSON.parse(
      NodeChildProcess.execFileSync(process.execPath, [helper, "scan"], {
        input: JSON.stringify({ root: plain, state: NodePath.join(state, "plain"), plain: true }),
        encoding: "utf8",
      }),
    ) as { changed: Record<string, string> };
    NodeAssert.equal(".runs/run-2/log.txt" in scanPlain.changed, false);
    NodeAssert.equal("note.txt" in scanPlain.changed, true);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "rsync uses --checksum instead of --ignore-times so same-size/same-second edits are never skipped",
  { skip: !has("rsync", "--version") },
  async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rsync-checksum-"));
    const src = NodePath.join(dir, "src");
    const dst = NodePath.join(dir, "dst");
    const argsFile = NodePath.join(dir, "rsync-args.txt");
    const shell = NodePath.join(dir, "ssh");
    NodeFS.mkdirSync(src, { recursive: true });
    NodeFS.mkdirSync(dst, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(src, "a.txt"), "hello\n");
    NodeFS.writeFileSync(
      shell,
      `#!/bin/sh
shift
printf '%s\\n' "$*" > ${JSON.stringify(argsFile)}
exec sh -c "$*"
`,
      { mode: 0o755 },
    );
    const stateDir = NodePath.join(dir, "state");
    const boxState = NodePath.join(dir, "box-state");
    NodeFS.mkdirSync(NodePath.join(boxState, "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(boxState, "bin/plain"), PLAIN_VIEW, { mode: 0o755 });
    const sync = new BoxCheckoutSync({
      link: {
        command: (script) => [shell, ["box", script]],
        run: (script, stdin) => runProcess(shell, ["box", script], stdin),
        remoteShell: shell,
        host: "box",
        stateDir: boxState,
      },
      stateDir,
      machine: "m1",
    });
    await sync.rsync("toBox", src, ["a.txt"]);
    const recorded = NodeFS.readFileSync(argsFile, "utf8");
    const serverFlags = /--server -([a-zA-Z]+)e\./.exec(recorded)?.[1] ?? "";
    NodeAssert.equal(serverFlags.includes("c"), true, recorded);
    NodeAssert.equal(serverFlags.includes("I"), false, recorded);
    NodeAssert.equal(recorded.includes("--ignore-times"), false, recorded);
    NodeAssert.equal(recorded.includes("-I"), false, recorded);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "packs history a shallow receiver lacks instead of thin deltas against it",
  { skip: !has("git", "--version") },
  () => {
    const { dir, sh } = fakeBox();
    const server = NodePath.join(dir, "server");
    NodeFS.mkdirSync(server);
    const here = sh(server);
    const baseline = deltaText(1);
    const other = deltaText(2);
    const changed = baseline.slice(0, -100) + "changed\n";
    NodeFS.writeFileSync(NodePath.join(server, "f.txt"), baseline);
    here(`git init -q -b main && ${identity} && git add . && git commit -qm A && git branch side`);
    NodeFS.writeFileSync(NodePath.join(server, "f.txt"), other);
    here("git commit -qam C");
    const shallowCommit = here("git rev-parse main");
    sh(dir)(`git clone -q --depth 1 --branch main 'file://${server}' box`);
    // The full host repository moves a branch off the shallow clone's history.
    here("git checkout -q side");
    NodeFS.writeFileSync(NodePath.join(server, "f.txt"), changed);
    here("git add . && git commit -qm D && git checkout -q main && git gc -q --prune=now");
    const sideCommit = here("git rev-parse side");
    const helper = NodePath.join(dir, "server-state/helper.mjs");
    const pack = (shallow?: ReadonlyArray<string>) =>
      NodeChildProcess.spawnSync(process.execPath, [helper, "pack"], {
        input: JSON.stringify({
          root: server,
          want: [sideCommit],
          have: [shallowCommit],
          index: false,
          ...(shallow === undefined ? {} : { shallow }),
        }),
      });
    const check = (label: string, bytes: Buffer) => {
      const box = NodePath.join(dir, `box-${label}`);
      NodeFS.cpSync(NodePath.join(dir, "box"), box, { recursive: true });
      const index = NodeChildProcess.spawnSync(
        "git",
        ["-C", box, "index-pack", "--stdin", "--fix-thin"],
        { input: bytes },
      );
      return { box, index };
    };

    const unfixed = pack();
    NodeAssert.equal(unfixed.status, 0, unfixed.stderr.toString());
    const old = check("old", unfixed.stdout);
    NodeAssert.notEqual(old.index.status, 0);
    NodeAssert.match(old.index.stderr.toString(), /unresolved delta/);

    const fixed = pack([shallowCommit]);
    NodeAssert.equal(fixed.status, 0, fixed.stderr.toString());
    const now = check("new", fixed.stdout);
    NodeAssert.equal(now.index.status, 0, now.index.stderr.toString());
    NodeChildProcess.execFileSync("git", [
      "-C",
      now.box,
      "update-ref",
      "refs/heads/side",
      sideCommit,
    ]);
    NodeAssert.equal(
      NodeChildProcess.execFileSync("git", ["-C", now.box, "fsck", "--no-dangling"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
      "",
    );
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "syncs a shallow box from a full host repository without unresolved deltas",
  { skip: !canMount },
  async () => {
    const { dir, work, boxWork, sync, command, sh } = fakeBox();
    const root = NodePath.join(work, "repo");
    NodeFS.mkdirSync(root);
    const baseline = deltaText(1);
    const other = deltaText(2);
    const changed = baseline.slice(0, -100) + "changed\n";
    NodeFS.writeFileSync(NodePath.join(root, "f.txt"), baseline);
    const here = sh(root);
    here(`git init -q -b main && ${identity} && git add . && git commit -qm A && git branch side`);
    NodeFS.writeFileSync(NodePath.join(root, "f.txt"), other);
    here("git commit -qam C");
    // The box starts with a shallow clone of main, then the full host moves a branch off its history.
    sh(dir)(`git clone -q --depth 1 --branch main 'file://${root}' '${boxWork}/repo'`);
    here("git checkout -q side");
    NodeFS.writeFileSync(NodePath.join(root, "f.txt"), changed);
    here("git add . && git commit -qm D && git checkout -q main && git gc -q --prune=now");
    const sideCommit = here("git rev-parse side");

    await sync.sync(root);
    const inBox = async (script: string) =>
      (await runProcess(...command(`git -C '${root}' ${script}`))).toString("utf8").trim();
    NodeAssert.equal(await inBox("rev-parse side"), sideCommit);
    NodeAssert.equal(await inBox("fsck --no-dangling"), "");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "fetches a stale public image directly without a server pack or unrelated refs",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({});
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const inBox = async (script: string) =>
        (await runProcess(...f.command(script))).toString("utf8").trim();
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse HEAD`), f.commitB);
      NodeAssert.equal(await inBox(`git -C '${f.root}' branch --show-current`), "main");
      NodeAssert.equal(await inBox(`cat '${f.root}/new.txt'`), "new");
      NodeAssert.equal(await inBox(`git -C '${f.root}' fsck --no-dangling`), "");
      NodeAssert.equal(
        await inBox(`git -C '${f.root}' for-each-ref '--format=%(refname)' refs/heads`),
        "refs/heads/main",
        "the server's unrelated branch stays out of the box",
      );
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse origin/main`), f.commitB);
      const calls = readGitCalls(f.calls);
      NodeAssert.equal(serverPacks(f.calls).length, 0, "no server pack was produced");
      const fetches = calls.filter((entry) => entry.side === "box" && entry.kind === "fetch");
      NodeAssert.equal(fetches.length, 1, "one incremental public fetch in the box");
      NodeAssert.match(fetches[0]!.rest, new RegExp(`--negotiation-tip=${f.commitA}`));
      NodeAssert.match(fetches[0]!.rest, new RegExp(f.commitB));
      await f.sync.sync(f.root);
      NodeAssert.equal(serverPacks(f.calls).length, 0, "second sync stays pack-free");
      NodeAssert.equal(
        readGitCalls(f.calls).filter((entry) => entry.kind === "fetch").length,
        1,
        "second sync fetches nothing",
      );
      NodeAssert.equal(
        await inBox(`git -C '${f.root}' for-each-ref '--format=%(refname)' refs/heads`),
        "refs/heads/main",
      );
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "starts a topic at the tracked default without moving unrelated image refs",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({});
    f.sh(f.root)(
      `git switch -qc topic && git update-ref refs/remotes/origin/trunk HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk`,
    );
    f.sh(f.boxRoot)(`git update-ref refs/remotes/origin/trunk '${f.commitA}'`);
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const git = async (args: string) =>
        (await runProcess(...f.command(`git -C '${f.root}' ${args}`))).toString("utf8").trim();
      NodeAssert.equal(await git("branch --show-current"), "topic");
      NodeAssert.equal(await git("rev-parse origin/trunk"), f.commitB);
      NodeAssert.equal(await git("rev-parse origin/main"), f.commitA);
      NodeAssert.equal(serverPacks(f.calls).length, 0);
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "reuses a current prepared image without fetching or packing",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({ current: true });
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const inBox = async (script: string) =>
        (await runProcess(...f.command(script))).toString("utf8").trim();
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse HEAD`), f.commitB);
      NodeAssert.equal(await inBox(`cat '${f.root}/new.txt'`), "new");
      NodeAssert.equal(await inBox(`git -C '${f.root}' fsck --no-dangling`), "");
      NodeAssert.equal(readGitCalls(f.calls).filter((entry) => entry.kind === "fetch").length, 0);
      NodeAssert.equal(serverPacks(f.calls).length, 0);
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "falls back to a small incremental server pack for unpublished public commits",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({ unpublished: true });
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const inBox = async (script: string) =>
        (await runProcess(...f.command(script))).toString("utf8").trim();
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse HEAD`), f.commitB);
      NodeAssert.equal(await inBox(`cat '${f.root}/new.txt'`), "new");
      NodeAssert.equal(await inBox(`git -C '${f.root}' fsck --no-dangling`), "");
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse origin/main`), f.commitA);
      const packs = serverPacks(f.calls);
      NodeAssert.equal(packs.length, 1);
      NodeAssert.ok(packs[0]!.bytes < 80_000, `incremental pack was ${packs[0]!.bytes} bytes`);
      NodeAssert.ok(packs[0]!.objects <= 8, `incremental pack had ${packs[0]!.objects} objects`);
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "falls back to an incremental server pack when the public remote is unavailable",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({ missingRemote: true });
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const inBox = async (script: string) =>
        (await runProcess(...f.command(script))).toString("utf8").trim();
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse HEAD`), f.commitB);
      NodeAssert.equal(await inBox(`cat '${f.root}/new.txt'`), "new");
      NodeAssert.equal(await inBox(`git -C '${f.root}' fsck --no-dangling`), "");
      const packs = serverPacks(f.calls);
      NodeAssert.equal(packs.length, 1);
      NodeAssert.ok(packs[0]!.bytes < 80_000, `incremental pack was ${packs[0]!.bytes} bytes`);
      NodeAssert.ok(packs[0]!.objects <= 8, `incremental pack had ${packs[0]!.objects} objects`);
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it(
  "preserves shallow state when updating a shallow prepared image from public",
  { skip: !canMount },
  async () => {
    const f = await publicImageFixture({ shallow: true });
    await withGitTestEnv(f.calls, async () => {
      await f.sync.sync(f.root);
      const inBox = async (script: string) =>
        (await runProcess(...f.command(script))).toString("utf8").trim();
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse HEAD`), f.commitB);
      NodeAssert.equal(await inBox(`cat '${f.root}/new.txt'`), "new");
      NodeAssert.equal(await inBox(`git -C '${f.root}' rev-parse --is-shallow-repository`), "true");
      NodeAssert.equal(await inBox(`git -C '${f.root}' fsck --no-dangling`), "");
      NodeAssert.equal(serverPacks(f.calls).length, 0);
      const fetches = readGitCalls(f.calls).filter(
        (entry) => entry.side === "box" && entry.kind === "fetch",
      );
      NodeAssert.equal(fetches.length, 1);
      NodeAssert.match(fetches[0]!.rest, new RegExp(`--negotiation-tip=${f.commitA}`));
    });
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  },
);

NodeTest.it("planSync never deletes a branch ref checked out by a worktree on either side", () => {
  const baseScan = (overrides: Record<string, unknown>) =>
    ({
      missing: false,
      hadBase: true,
      where: { top: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git" },
      changed: {},
      deleted: [],
      left: [],
      count: 0,
      clean: [],
      gone: [],
      head: "1111111111111111111111111111111111111111",
      elsewhere: [],
      refs: {},
      admin: {},
      index: "idx",
      base: { refs: {}, admin: {}, index: "idx" },
      ...overrides,
    }) as Parameters<typeof planSync>[0];

  const sha = "1111111111111111111111111111111111111111";
  // Box has refs/heads/master checked out in another worktree; server no longer has it.
  const toBoxPlan = planSync(
    baseScan({
      refs: {},
      base: { refs: { "refs/heads/master": sha }, admin: {}, index: "idx" },
    }),
    baseScan({
      refs: { "refs/heads/master": sha },
      elsewhere: ["refs/heads/master"],
      base: { refs: { "refs/heads/master": sha }, admin: {}, index: "idx" },
    }),
  );
  NodeAssert.deepEqual(
    toBoxPlan.refsToBox,
    [],
    "must not delete branch checked out in box worktree",
  );

  // Server has refs/heads/master checked out as HEAD; box deleted it.
  const toServerPlan = planSync(
    baseScan({
      refs: { "refs/heads/master": sha },
      admin: { HEAD: Buffer.from("ref: refs/heads/master\n").toString("base64") },
      base: { refs: { "refs/heads/master": sha }, admin: {}, index: "idx" },
    }),
    baseScan({
      refs: {},
      base: { refs: { "refs/heads/master": sha }, admin: {}, index: "idx" },
    }),
  );
  NodeAssert.deepEqual(
    toServerPlan.refsToServer,
    [],
    "must not delete branch checked out as server HEAD",
  );
});
