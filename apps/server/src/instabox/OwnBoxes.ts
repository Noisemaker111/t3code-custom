// oxlint-disable effecttsgo/node-builtin-import -- docker on another server of ours, over ssh.
/**
 * Boxes on a server of our own, beside InstaBox's: containers there, from an image filled the same way.
 * `<T3 state>/own-boxes.json` names the server; without it, or past its `until`, there are none.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { InstaBoxApiError, type InstaBoxClient, type InstaBoxMachine } from "./InstaBoxClient.ts";

const PREFIX = "own_";
const FIRST_PORT = 2201;
const LABEL = "t3box";
const CORES = 4;

export interface OwnBoxesConfig {
  /** Host alias that ssh on this server knows, with an account that may use docker. */
  readonly ssh: string;
  /** The same server's address, where each box answers on a port of its own. */
  readonly address: string;
  readonly image: string;
  readonly slots: number;
  /** How many cores the server has; each box gets four of them, shared with others past the end. */
  readonly cores: number;
  /** ISO time after which the server is gone. */
  readonly until: string;
}

interface Done {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
type Run = (command: string, timeoutSeconds?: number) => Promise<Done>;

const overSsh =
  (host: string): Run =>
  (command, timeoutSeconds = 60) =>
    new Promise((resolve) => {
      const options = [
        "BatchMode=yes",
        "ConnectTimeout=10",
        "ServerAliveInterval=15",
        "LogLevel=ERROR",
      ].flatMap((option) => ["-o", option]);
      const child = NodeChildProcess.spawn("ssh", ["-T", ...options, host, "bash -s"], {
        stdio: ["pipe", "pipe", "pipe"],
        timeout: timeoutSeconds * 1000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", (cause) => resolve({ code: 255, stdout, stderr: String(cause) }));
      child.on("close", (code) => resolve({ code: code ?? 255, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(command);
    });

export const readOwnBoxes = (file: string): OwnBoxesConfig | null =>
  NodeFS.existsSync(file)
    ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as OwnBoxesConfig)
    : null;

/** `base` with our own boxes first, and InstaBox's when ours are all taken. */
export function withOwnBoxes(
  base: InstaBoxClient,
  config: () => OwnBoxesConfig | null,
  now: () => number,
  runOn: (host: string) => Run = overSsh,
): InstaBoxClient {
  const open = () => {
    const at = config();
    return at !== null && now() < Date.parse(at.until) ? at : null;
  };
  const failed = (path: string, detail: string) =>
    new InstaBoxApiError({ status: 500, method: "SSH", path, detail });
  const run = (at: OwnBoxesConfig, path: string, command: string) =>
    Effect.promise(() => runOn(at.ssh)(command)).pipe(
      Effect.filterOrFail(
        (done) => done.code === 0,
        (done) => failed(path, (done.stderr || done.stdout).trim().slice(-400)),
      ),
      Effect.map((done) => done.stdout),
    );
  const list = (at: OwnBoxesConfig) =>
    run(
      at,
      "list",
      `docker ps -a --filter label=${LABEL} --format '{{.Names}} {{.State}} {{.Label "port"}}'`,
    ).pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [id = "", state = "", port = "0"] = line.split(" ");
            return { id, state, port: Number(port) };
          }),
      ),
    );
  const machine = (id: string, state: string): InstaBoxMachine => ({
    id,
    name: id,
    state: state === "paused" ? "suspended" : state === "exited" ? "stopped" : state,
  });
  const find = (id: string) =>
    Effect.suspend(() => {
      const at = open();
      // Past the end the server is gone; what its boxes held was saved here every half minute.
      if (at === null) return Effect.succeed(null);
      return Effect.map(list(at), (all) => {
        const found = all.find((one) => one.id === id);
        return found === undefined ? null : { at, ...found };
      });
    });
  const present = (id: string) =>
    Effect.filterOrFail(
      find(id),
      (found) => found !== null,
      () => failed(id, "this box is gone"),
    );
  // One at a time, or two would pick the same port.
  const creating = Semaphore.makeUnsafe(1);
  const ours = (id: string) => id.startsWith(PREFIX);

  return {
    ...base,
    owns: ours,
    ownRoom: Effect.suspend(() => {
      const at = open();
      if (at === null) return Effect.succeed(false);
      return list(at).pipe(
        Effect.map((all) => all.length < at.slots),
        Effect.catch((error) =>
          Effect.logWarning("Our own server does not answer; InstaBox's boxes are used", {
            detail: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
    }),
    createMachine: Effect.fn("OwnBoxes.createMachine")(function* (input) {
        const at = open();
        const all = at === null ? null : yield* list(at).pipe(Effect.orElseSucceed(() => null));
        if (at === null || all === null || all.length >= at.slots) {
          return yield* base.createMachine(input);
        }
        const taken = new Set(all.map(({ port }) => port));
        let port = FIRST_PORT;
        while (taken.has(port)) port += 1;
        const core = ((port - FIRST_PORT) * CORES) % at.cores;
        const id = `${PREFIX}${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        yield* run(
          at,
          "create",
          [
            `docker run -d --init --name ${id} --hostname ${input.name}`,
            `--label ${LABEL} --label port=${port} -p ${port}:22`,
            // Named cores, not a share: programs count the cores they see to decide how much to start.
            `--cpuset-cpus ${core}-${core + CORES - 1}`,
            "--memory 8g --memory-swap 8g --pids-limit 8192",
            "--tmpfs /tmp:exec,mode=1777,size=2g",
            // As in InstaBox's: io_uring for Blood, and mounting a private folder read-only.
            "--security-opt seccomp=unconfined --security-opt apparmor=unconfined",
            "--cap-add SYS_ADMIN --device /dev/fuse",
            at.image,
          ].join(" "),
        );
        input.onAccepted?.(id);
        return machine(id, "running");
      }, creating.withPermit),
    getMachine: (id) =>
      ours(id)
        ? Effect.map(find(id), (found) => (found === null ? null : machine(id, found.state)))
        : base.getMachine(id),
    resumeMachine: (id) =>
      ours(id)
        ? present(id).pipe(
            Effect.flatMap(({ at, state }) =>
              run(at, id, `docker ${state === "paused" ? "unpause" : "start"} ${id}`),
            ),
            Effect.as(machine(id, "running")),
          )
        : base.resumeMachine(id),
    suspendMachine: (id) =>
      ours(id)
        ? present(id).pipe(
            Effect.flatMap(({ at, state }) =>
              state === "running" ? Effect.asVoid(run(at, id, `docker pause ${id}`)) : Effect.void,
            ),
          )
        : base.suspendMachine(id),
    deleteMachine: (id) =>
      ours(id)
        ? Effect.flatMap(find(id), (found) =>
            found === null ? Effect.void : Effect.asVoid(run(found.at, id, `docker rm -f ${id}`)),
          )
        : base.deleteMachine(id),
    createSshToken: (id) =>
      ours(id)
        ? Effect.map(present(id), ({ at, port }) => ({
            id,
            machineId: id,
            host: at.address,
            port,
            token: "t3",
            command: "",
            expiresAt: at.until,
          }))
        : base.createSshToken(id),
    exec: (id, input) =>
      ours(id)
        ? Effect.flatMap(present(id), ({ at }) => {
            const script = Buffer.from(input.cmd ?? "").toString("base64");
            const command = `echo ${script} | base64 -d | docker exec -i -u t3 -e HOME=/srv/t3 -w /srv/t3 ${id} bash -s`;
            return Effect.map(
              Effect.promise(() => runOn(at.ssh)(command, input.timeoutSeconds)),
              ({ code, stdout, stderr }) => ({
                stdout,
                stderr,
                exitCode: code,
                timedOut: false,
                truncated: false,
                oomKilled: false,
              }),
            );
          })
        : base.exec(id, input),
  };
}
