// oxlint-disable effecttsgo/node-builtin-import -- one small Node process that starts all others.
/**
 * Runs the box sync's git, ssh and rsync. Starting a process copies the memory map of the one that
 * starts it, which held this server's only thread for about 15 ms each, hundreds of times a minute.
 * So one small process, started once, starts them and answers with what they printed.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

export type BoxCommand = readonly [command: string, args: ReadonlyArray<string>];

interface Answer {
  readonly id: number;
  readonly out: Uint8Array;
  readonly err: string;
  /** Of each program: its exit code, or null when a signal ended it or it never started. */
  readonly codes: ReadonlyArray<number | null>;
  readonly failed?: { readonly message: string; readonly code?: string };
}

// Text because the bundled server has no file of its own to start it from.
const STARTER = String.raw`
import { spawn } from "node:child_process";
let running = 0;
let left = false;
const end = () => { if (left && running === 0) process.exit(0); };
// Copies that are running end first, also when the server is told to stop.
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => {});
process.on("disconnect", () => { left = true; end(); });
process.on("message", ({ id, commands, input, before, timeout, env }) => {
  running += 1;
  const out = [];
  let err = "";
  let failed;
  const children = commands.map(([command, args]) => spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], timeout, env }));
  const last = children.at(-1);
  const ended = children.map((child) => new Promise((resolve) => {
    child.stderr.on("data", (chunk) => { err = (err + chunk.toString("utf8")).slice(-2000); });
    // A program that exits early closes its input; its exit code says why.
    child.stdin.on("error", () => {});
    child.on("error", (error) => { failed ??= { message: error.message, code: error.code }; resolve(null); });
    child.on("close", resolve);
  }));
  last.stdout.on("data", (chunk) => out.push(chunk));
  if (last !== children[0]) {
    if (before) last.stdin.write(before);
    children[0].stdout.pipe(last.stdin);
    // One that fails takes nothing more, and the first would then wait for it without end.
    last.on("close", (code) => {
      if (code !== 0) children[0].kill();
      children[0].stdout.resume();
    });
  }
  children[0].stdin.end(input);
  Promise.all(ended).then((codes) => {
    running -= 1;
    if (process.connected) process.send({ id, out: Buffer.concat(out), err: err.trim(), codes, failed }, end);
    else end();
  });
});
`;

interface Waiting {
  readonly what: string;
  readonly since: number;
  readonly resolve: (answer: Answer) => void;
  readonly reject: (cause: Error) => void;
}

/** The programs that have run for longer than this, for the log. */
export const runningLongerThan = (ms: number): ReadonlyArray<string> =>
  [...waiting.values()]
    .filter(({ since }) => performance.now() - since > ms)
    .map(({ what, since }) => `${what} (${Math.round((performance.now() - since) / 1000)} s)`);

let starter: NodeChildProcess.ChildProcess | null = null;
let asked = 0;
const waiting = new Map<number, Waiting>();

function start(): NodeChildProcess.ChildProcess {
  const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", STARTER], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    serialization: "advanced",
  });
  const gone = (why: string) => {
    if (starter !== child) return;
    starter = null;
    for (const { reject } of waiting.values()) reject(new Error(why));
    waiting.clear();
  };
  child.on("message", (message) => {
    const answer = message as Answer;
    waiting.get(answer.id)?.resolve(answer);
    waiting.delete(answer.id);
    // Only a command that is running keeps this process alive.
    if (waiting.size === 0) child.channel?.unref();
  });
  child.on("error", (cause) => gone(`Could not start the box's commands: ${cause.message}`));
  child.on("exit", (code, signal) => gone(`The box's commands ended (${signal ?? code}).`));
  child.unref();
  return child;
}

function ask(
  commands: ReadonlyArray<BoxCommand>,
  input: string | Uint8Array,
  options: { readonly before?: Uint8Array; readonly timeout?: number } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const child = (starter ??= start());
    const id = (asked += 1);
    // The last argument of ssh is what it runs in the box.
    const what = commands
      .map(([command, args]) => `${NodePath.basename(command)} ${args.at(-1)?.slice(0, 160) ?? ""}`)
      .join(" | ");
    waiting.set(id, { resolve, reject, what, since: performance.now() });
    child.channel?.ref();
    // The environment as it is now, not as it was when the small process started.
    child.send({ id, commands, input, env: { ...process.env }, ...options }, (cause) => {
      if (cause !== null && waiting.delete(id)) reject(cause);
    });
  });
}

/** What a program printed; fails with its exit `code` when that is not zero. */
export async function runProcess(
  command: string,
  args: ReadonlyArray<string>,
  input: string | Uint8Array = "",
): Promise<Buffer> {
  const { out, err, codes, failed } = await ask([[command, args]], input);
  if (failed !== undefined) throw Object.assign(new Error(failed.message), { code: failed.code });
  const [code] = codes;
  if (code !== 0) {
    const what = `${NodePath.basename(command)} ${args.slice(0, 2).join(" ")}`;
    throw Object.assign(new Error(`${what} exited ${code}: ${err}`), { code });
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

/** Like `runProcess`, but answers a failure too, and ends a program that takes too long. */
export async function tryProcess(
  command: string,
  args: ReadonlyArray<string>,
  input: string,
  timeout: number,
): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }> {
  const { out, err, codes, failed } = await ask([[command, args]], input, { timeout });
  return {
    code: codes[0] ?? null,
    out: Buffer.from(out).toString("utf8"),
    err: failed?.message ?? err,
  };
}

/** Sends one program's output, after `before`, into another, and gives what that one printed. */
export async function pipeline(
  from: BoxCommand,
  input: string,
  to: BoxCommand,
  before?: Uint8Array,
): Promise<Buffer> {
  const { out, err, codes, failed } = await ask([from, to], input, before && { before });
  if (failed !== undefined || codes.some((code) => code !== 0)) {
    const why = failed?.message ?? err;
    throw new Error(`Copying git objects failed (${codes.join(", ")}): ${why}`);
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}
