// oxlint-disable effecttsgo/node-builtin-import -- one agent's process and a small folder on this server.
/**
 * Tries this build on one real InstaBox before any chat depends on it: a box of its own is made, set up and
 * given a folder and an agent's command by the code that serves chats, saved, and deleted, also on a failure.
 * Its records and keys are in a folder of its own; of the live server it only reads the box time spent.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { runProcess } from "./boxCommands.ts";
import type { InstaBoxApiError, InstaBoxClient } from "./InstaBoxClient.ts";
import type { InstaBoxThreadManagerShape } from "./InstaBoxThreadManager.ts";

const THREAD = "release-trial";
const LONGEST = "150 seconds";
const COMMAND_MS = 60_000;
/** In a trial's folder: the box it made, until that is deleted. */
const BOX_FILE = "box-to-delete";

export class BoxTrialError extends Schema.TaggedError<BoxTrialError>()("BoxTrialError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
const failed = (detail: string) => new BoxTrialError({ detail });
const doing = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => failed(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`),
  });

/** The account as a trial may use it: one box, noted on disk before it even runs. */
export function oneBoxOnly(client: InstaBoxClient, folder: string): InstaBoxClient {
  let first: Effect.Effect<never, InstaBoxApiError> | null = null;
  return {
    ...client,
    createMachine: (input) =>
      Effect.suspend(() => {
        // Making it failed, and another try would hide that this build needed one.
        if (first !== null) return first;
        first = Effect.never;
        return client
          .createMachine({
            ...input,
            onAccepted: (machineId) => {
              NodeFS.writeFileSync(NodePath.join(folder, BOX_FILE), machineId);
              input.onAccepted?.(machineId);
            },
          })
          .pipe(Effect.tapError((error) => Effect.sync(() => (first = Effect.fail(error)))));
      }),
  };
}

/** Deletes the box a trial in this folder made, and makes sure that it is gone. */
export const deleteBox = Effect.fn("BoxTrial.deleteBox")(function* (
  client: Pick<InstaBoxClient, "getMachine" | "deleteMachine">,
  folder: string,
) {
  const file = NodePath.join(folder, BOX_FILE);
  if (!NodeFS.existsSync(file)) return;
  const machineId = NodeFS.readFileSync(file, "utf8");
  const gone = Effect.gen(function* () {
    if ((yield* client.getMachine(machineId)) !== null) yield* client.deleteMachine(machineId);
  });
  yield* gone.pipe(
    Effect.retry({ times: 3 }),
    Effect.timeout("60 seconds"),
    Effect.mapError((error) =>
      failed(
        `THE TRIAL'S BOX ${machineId} IS STILL THERE AND COSTS MONEY: ${error.message}. The next trial tries to delete it again.`,
      ),
    ),
  );
  NodeFS.rmSync(file);
});

const git = (folder: string, ...args: ReadonlyArray<string>) =>
  runProcess("git", ["-C", folder, "-c", "user.name=t3", "-c", "user.email=t3@box", ...args]);

/** Runs a command as a chat's agent runs, whose input stays open while it works. */
const runAgent = (command: string, args: ReadonlyArray<string>) =>
  doing(
    "running an agent's command",
    () =>
      new Promise<string>((resolve, reject) => {
        const agent = NodeChildProcess.spawn(command, args, {
          stdio: "pipe",
          timeout: COMMAND_MS,
        });
        let said = "";
        for (const stream of [agent.stdout, agent.stderr]) {
          stream.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
        }
        agent.on("error", reject);
        agent.on("close", (code, signal) =>
          code === 0
            ? resolve(said)
            : reject(new Error(`it ended with ${code ?? signal}: ${said.trim().slice(-600)}`)),
        );
      }),
  );

/** What one chat needs of a box, from the first message to its saved work. */
export const tryBox = Effect.fn("BoxTrial.tryBox")(function* (
  manager: Pick<
    InstaBoxThreadManagerShape,
    "wrapCommand" | "releaseUnit" | "wanted" | "waitsFor" | "onAboutThread"
  >,
  folder: string,
  env: NodeJS.ProcessEnv,
) {
  const work = NodePath.join(folder, "work");
  // Like a chat somebody waits in, which may use what was approved past the plan.
  const writtenAt = yield* Clock.currentTimeMillis;
  manager.onAboutThread(() => Effect.succeed({ writtenAt, startedBy: null }));
  yield* doing("making a folder", async () => {
    NodeFS.mkdirSync(work, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(work, "from-server"), "from the server\n");
    await git(work, "init", "-q", "-b", "main");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "one");
  });
  const script = [
    "set -e",
    "cat from-server",
    "claude --version",
    "codex --version",
    "git log --oneline | cat",
    "echo from the box > from-box",
  ].join("\n");
  const run = Effect.gen(function* () {
    const agent = yield* manager
      .wrapCommand({
        threadId: THREAD,
        // By this name a command gets what Claude gets in a box.
        name: "claude",
        command: "bash",
        args: ["-c", script],
        cwd: work,
        env,
      })
      .pipe(Effect.mapError((error) => failed(error.message)));
    const said = yield* runAgent(agent.command, agent.args);
    if (!said.includes("from the server")) {
      return yield* failed(`the folder did not reach the box; the command said: ${said}`);
    }
    yield* manager.releaseUnit(agent.unit!);
    const saved = NodePath.join(work, "from-box");
    if (!NodeFS.existsSync(saved) || NodeFS.readFileSync(saved, "utf8").trim() !== "from the box") {
      return yield* failed("what was made in the box was not saved to the server");
    }
  });
  const full = manager.wanted.pipe(
    Effect.andThen(
      failed(
        "NOT TRIED: InstaBox's plan has no place free for a box, so nothing is known about this build. Free one (archive a chat) and stage again.",
      ),
    ),
  );
  const slow = Effect.sleep(LONGEST).pipe(
    Effect.andThen(manager.waitsFor(THREAD)),
    Effect.flatMap((step) =>
      failed(`it took longer than ${LONGEST}${step === undefined ? "" : `, waiting for ${step}`}`),
    ),
  );
  // Starting an agent cannot be interrupted, so whoever gives up does not wait for it.
  const running = yield* Effect.forkDetach(run);
  yield* Effect.raceFirst(Effect.interruptible(Fiber.join(running)), Effect.raceFirst(full, slow));
});
