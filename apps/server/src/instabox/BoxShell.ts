// oxlint-disable effecttsgo/node-builtin-import -- a unix socket between an agent's shell and this server.
/**
 * For an agent whose sign-in must stay on this server. The agent runs here unmodified, and the shells it
 * finds are this program, which runs each command in the thread's box. It never runs one here: without
 * an answer from T3, or when the work cannot be saved, the command fails and says why.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

const SHELLS = ["bash", "sh", "zsh", "dash"];

const shellProgram = (socket: string, name: string) => String.raw`#!${process.execPath}
const { spawn } = require("node:child_process");
const socket = require("node:net").connect(${JSON.stringify(socket)});
const fail = (text) => { process.stderr.write("[thread box] " + text + "\n"); process.exit(125); };
let text = "", code = null, child = null;
const send = (message) => socket.write(JSON.stringify(message) + "\n");
socket.on("error", (error) => fail("T3 did not answer, so the command did not run: " + error.message));
socket.on("close", () => fail(code === null ? "T3 went away; the command was stopped" : "T3 went away before the work was saved"));
socket.on("data", (chunk) => {
  text += chunk;
  for (let end; (end = text.indexOf("\n")) !== -1;) {
    const message = JSON.parse(text.slice(0, end));
    text = text.slice(end + 1);
    if (message.error) fail(message.error);
    if (message.saved) process.exit(code);
    const { HOME, TERM, LANG, T3CODE_THREAD_ID } = process.env;
    child = spawn(message.command, [...message.args, ...process.argv.slice(2)], {
      stdio: "inherit", env: { HOME, TERM, LANG, T3CODE_THREAD_ID, PATH: "/usr/local/bin:/usr/bin:/bin" },
    });
    child.on("error", (error) => fail(error.message));
    child.on("exit", (status, signal) => { code = status ?? 128 + (signal === "SIGKILL" ? 9 : 15); send({ ended: code }); });
  }
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { child?.kill(signal); process.exit(130); });
send({ shell: ${JSON.stringify(name)}, cwd: process.cwd(), args: process.argv.slice(2) });
`;

export interface BoxShellRun {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Saves what the command did. Also called when the agent stopped it, with `stopped` set. */
  readonly end: (stopped: boolean) => Promise<void>;
}

export interface BoxShell {
  /** The folder that holds the shells; it goes first in the agent's PATH. */
  readonly folder: string;
  readonly close: () => void;
}

/**
 * Extracts Antigravity generated output/log files referenced by a shell command, strictly scoped to
 * `<profileDir>/antigravity-acp/brain/<convId>/.system_generated/(steps|tasks)/...` for one thread.
 */
export function antigravityOutputFiles(
  args: ReadonlyArray<string>,
  profileDir: string | undefined,
  allowedConvId: string | undefined,
): { readonly files: ReadonlyArray<string>; readonly convId: string | undefined } {
  if (profileDir === undefined || args.length === 0) return { files: [], convId: allowedConvId };
  const brainPrefix = `${NodePath.resolve(profileDir, "antigravity-acp", "brain")}${NodePath.sep}`;
  const escaped = brainPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `${escaped}([A-Za-z0-9_-]+)/\\.system_generated/(?:steps|tasks)/[^\\s'"\`|;&<>()]+`,
    "g",
  );
  let convId = allowedConvId;
  const found = new Set<string>();
  for (const arg of args) {
    for (const match of arg.matchAll(pattern)) {
      const candidate = match[0]!;
      const matchedConv = match[1]!;
      if (candidate.includes("..")) continue;
      if (convId !== undefined && matchedConv !== convId) continue;
      convId ??= matchedConv;
      const resolved = NodePath.resolve(candidate);
      const expectedPrefix = `${brainPrefix}${convId}${NodePath.sep}.system_generated${NodePath.sep}`;
      if (resolved.startsWith(expectedPrefix)) found.add(resolved);
    }
  }
  return { files: [...found], convId };
}

/** Makes the shells for one agent process. `start` brings the box up to date and says how to run in it. */
export async function openBoxShell(
  folder: string,
  start: (shell: string, cwd: string, args: ReadonlyArray<string>) => Promise<BoxShellRun>,
): Promise<BoxShell> {
  NodeFS.rmSync(folder, { recursive: true, force: true });
  NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const socket = NodePath.join(folder, "t3");
  for (const name of SHELLS) {
    NodeFS.writeFileSync(NodePath.join(folder, name), shellProgram(socket, name), { mode: 0o700 });
  }
  const server = NodeNet.createServer((client) => {
    let text = "";
    let run: BoxShellRun | undefined;
    let ended = false;
    let gone = false;
    const say = (message: object) => {
      if (!gone) client.write(`${JSON.stringify(message)}\n`);
    };
    const refuse = (cause: unknown) =>
      say({ error: cause instanceof Error ? cause.message : String(cause) });
    const stop = () => {
      if (run === undefined || ended) return;
      ended = true;
      run.end(true).catch(() => {});
    };
    client.on("error", () => {});
    client.on("close", () => {
      gone = true;
      stop();
    });
    client.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end === -1) return;
      const message = JSON.parse(text.slice(0, end)) as {
        shell?: string;
        cwd?: string;
        args?: ReadonlyArray<string>;
      };
      text = text.slice(end + 1);
      if (run === undefined) {
        start(
          message.shell ?? "bash",
          message.cwd ?? "/",
          Array.isArray(message.args) ? message.args : [],
        ).then((started) => {
          run = started;
          if (gone) stop();
          else say({ command: started.command, args: started.args });
        }, refuse);
        return;
      }
      ended = true;
      run.end(false).then(() => say({ saved: true }), refuse);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return {
    folder,
    close: () => {
      server.close();
      NodeFS.rmSync(folder, { recursive: true, force: true });
    },
  };
}
