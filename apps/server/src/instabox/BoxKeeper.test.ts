// oxlint-disable effecttsgo/node-builtin-import -- drives the box's own programs through node:test.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { BOX_HELPER } from "./BoxHelper.ts";
import { BOX_KEEPER } from "./BoxKeeper.ts";
import type { KeptJobs } from "./BoxSync.ts";

/** Runs the commands it is given, each by a file, a pipe or a terminal, and kills them when it ends. */
const AGENT = `
import fcntl, os, pty, signal, sqlite3, subprocess, sys, threading
jobs = []
held = open(sys.argv[1] + "/conversation.lock", "w")
fcntl.flock(held, fcntl.LOCK_EX)
base = sqlite3.connect(sys.argv[1] + "/state.db", isolation_level=None, check_same_thread=False)
base.execute("pragma journal_mode=wal")
base.execute("create table if not exists t(x)")
base.execute("begin immediate")
base.execute("insert into t values (1)")
threading.Timer(0.3, base.execute, ["commit"]).start()
for at, (kind, command) in enumerate(zip(sys.argv[2::2], sys.argv[3::2])):
    way = dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    if kind == "file": way["stdout"] = open(sys.argv[1] + "/%d.out" % at, "w")
    if kind == "hook": way["stdin"] = subprocess.PIPE
    if kind == "terminal":
        mine, theirs = pty.openpty()
        way = dict(stdin=theirs, stdout=theirs)
    jobs.append(subprocess.Popen(["bash", "-c", command], stderr=subprocess.STDOUT, start_new_session=True, **way))
    if kind == "terminal": os.close(theirs)
print("ready", flush=True)
sys.stdin.read()
for job in jobs: os.killpg(job.pid, signal.SIGKILL)
`;

const linux = NodeFS.existsSync("/proc/self/stat");
const once = (from: NodeJS.EventEmitter, name: string) =>
  new Promise<ReadonlyArray<unknown>>((resolve) =>
    from.once(name, (...args: ReadonlyArray<unknown>) => resolve(args)),
  );

/** Fails unless the agent's locks are free. */
const NEXT_CLIENT = `
import fcntl, sqlite3, sys
fcntl.flock(open(sys.argv[1] + "/conversation.lock", "w"), fcntl.LOCK_EX | fcntl.LOCK_NB)
sqlite3.connect(sys.argv[1] + "/state.db", timeout=0, isolation_level=None).execute("begin immediate")
`;

/** Once the keeper has listed the commands it keeps. */
async function written(record: string) {
  NodeFS.mkdirSync(record, { recursive: true });
  const watcher = NodeFS.watch(record);
  while (!NodeFS.existsSync(NodePath.join(record, "jobs.json"))) await once(watcher, "change");
  watcher.close();
}

function box(test: NodeTest.TestContext) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-keeper-"));
  const unit = `instabox:${NodePath.basename(dir)}`;
  const file = (name: string) => NodePath.join(dir, name);
  NodeFS.writeFileSync(file("keeper.py"), BOX_KEEPER);
  NodeFS.writeFileSync(file("helper.mjs"), BOX_HELPER);
  NodeFS.writeFileSync(file("agent.py"), AGENT);
  const helper = async <A>(command: string): Promise<A> => {
    const child = NodeChildProcess.spawn("node", [file("helper.mjs"), command, unit], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    child.stdout.on("data", (data: Buffer) => (said += data.toString()));
    await once(child, "close");
    return JSON.parse(said) as A;
  };
  test.after(async () => {
    await helper("reap");
    NodeFS.rmSync(dir, { recursive: true });
  });
  /** An agent with these commands, once they run. */
  const start = async (...commands: ReadonlyArray<string>) => {
    const agent = NodeChildProcess.spawn(
      "python3",
      ["-IS", file("keeper.py"), "python3", file("agent.py"), dir, ...commands],
      { env: { ...process.env, T3CODE_BOX_UNIT: unit }, stdio: ["pipe", "pipe", "inherit"] },
    );
    await once(agent.stdout, "data");
    const ended = once(agent, "exit");
    return { agent, ended };
  };
  return { file, helper, start };
}

NodeTest.it("commands go on when the agent's connection ends", { skip: !linux }, async (test) => {
  const { file, helper, start } = box(test);
  const go = file("go");
  const wait = (then: string) => `echo begun; until [ -e ${go} ]; do sleep 0.05; done; ${then}`;
  const { agent, ended } = await start(
    "file",
    wait("echo file; exit 7"),
    "pipe",
    wait("head -c 200000 /dev/zero | tr '\\0' x; echo; echo pipe"),
    "terminal",
    wait("echo terminal; kill -9 $$"),
    "hook",
    "sleep 1000",
  );
  agent.stdin.destroy();
  agent.stdout.destroy();
  const record = file(`jobs/instabox:${NodePath.basename(file("."))}`);
  await written(record);
  // The next client takes the conversation and writes, while the commands of the frozen one still run.
  NodeChildProcess.execFileSync("python3", ["-c", NEXT_CLIENT, file(".")]);
  const jobs = helper<{ kept: KeptJobs }>("jobs");
  NodeFS.writeFileSync(go, "");
  await ended;
  const { kept } = await jobs;
  const over = (kept ?? (await helper<{ kept: KeptJobs }>("jobs")).kept).jobs;
  const found = Object.fromEntries(over.map((job) => [job.last.trim().split(/\s+/).at(-1), job]));
  NodeAssert.deepEqual(Object.keys(found).sort(), ["file", "pipe", "terminal"]);
  NodeAssert.equal(found.file?.code, 7);
  NodeAssert.equal(found.pipe?.code, 0);
  NodeAssert.equal(found.terminal?.code, 128 + 9);
  NodeAssert.ok(NodeFS.statSync(found.pipe!.output!).size > 200_000);
  await helper("reap");
  NodeAssert.equal((await helper<{ kept: null }>("jobs")).kept, null, "it is told once");
});

NodeTest.it(
  "an agent without commands ends with its connection",
  { skip: !linux },
  async (test) => {
    const { file, start } = box(test);
    const { agent, ended } = await start("hook", "sleep 1000");
    agent.stdin.end();
    NodeAssert.deepEqual(await ended, [0, null]);
    NodeAssert.ok(!NodeFS.existsSync(file("jobs")));
  },
);

NodeTest.it("a stop ends the commands of a frozen agent too", { skip: !linux }, async (test) => {
  const { file, helper, start } = box(test);
  const { agent, ended } = await start("file", "sleep 1000");
  const record = file(`jobs/instabox:${NodePath.basename(file("."))}`);
  agent.stdin.destroy();
  await written(record);
  NodeAssert.deepEqual(await helper("reap"), { left: 0 });
  await ended;
});
