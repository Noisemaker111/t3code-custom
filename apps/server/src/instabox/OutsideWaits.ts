// oxlint-disable effecttsgo/node-builtin-import -- one small file in T3's state folder.
/**
 * Waits for GitHub or for time that T3 does itself, so that a chat with nothing else to do holds no box.
 * The chat's agent ends with its box, and is woken with what happened. Kept in a file, so a restart of T3
 * loses none.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterPendingWait } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitHubGateway from "../github/GitHubGateway.ts";
import type { GitHubRead } from "../github/GitHubWatcher.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import { type BoxRepositories, repositoriesOf } from "./BoxGitHub.ts";
import { outsideWait } from "./outsideWait.ts";

type Target =
  | { readonly kind: "run"; readonly repository: string; readonly number: string }
  | {
      readonly kind: "pull";
      readonly repository: string;
      readonly number: string;
      readonly checks: boolean;
    }
  | { readonly kind: "time"; readonly at: number; readonly prompt?: string | undefined };

interface Held {
  /** Names the message that ends it, so that one is never sent twice. */
  readonly id: string;
  readonly targets: ReadonlyArray<Target>;
}

export interface OutsideWaitsShape {
  /** Takes over all a chat waits for. False, taking none, when any of it is not T3's to wait for. */
  readonly hold: (input: {
    readonly threadId: string;
    readonly folder: string;
    readonly waits: ReadonlyArray<ProviderAdapterPendingWait>;
  }) => Effect.Effect<boolean>;
  readonly forget: (threadId: string) => Effect.Effect<void>;
  /** The chats of which a wait has ended, with what to tell each. */
  readonly ended: Effect.Effect<
    ReadonlyArray<{ readonly threadId: string; readonly id: string; readonly text: string }>
  >;
}

export const OutsideWaits = Context.Reference<OutsideWaitsShape>("@t3tools/server/OutsideWaits", {
  defaultValue: () => ({
    hold: () => Effect.succeed(false),
    forget: () => Effect.void,
    ended: Effect.succeed([]),
  }),
});

class CannotLook extends Schema.TaggedError<CannotLook>()("CannotLook", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}
const asking = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new CannotLook({ cause }) });

const LOOK_EVERY = "10 seconds";

const nameOf = (target: Target) =>
  target.kind === "time"
    ? `the time ${DateTime.formatIso(DateTime.makeUnsafe(target.at)).slice(0, 16)}Z`
    : `https://github.com/${target.repository}/${target.kind === "run" ? "actions/runs" : "pull"}/${target.number}`;

/** How a target ended, or null while it goes on. Throws when GitHub does not say. */
async function endOf(read: GitHubRead, target: Target, now: number): Promise<string | null> {
  if (target.kind === "time") return now >= target.at ? `${nameOf(target)} has come` : null;
  const ask = async (path: string) => {
    const answer = await read(`/repos/${target.repository}/${path}`);
    if (answer.status !== 200) {
      throw new Error(`GitHub answered ${answer.status} for ${nameOf(target)}`);
    }
    return JSON.parse(String(answer.body)) as unknown;
  };
  if (target.kind === "run") {
    const run = (await ask(`actions/runs/${target.number}`)) as {
      status: string;
      conclusion: string | null;
    };
    return run.status === "completed" ? `${nameOf(target)} ended: ${run.conclusion}` : null;
  }
  const pull = (await ask(`pulls/${target.number}`)) as {
    state: string;
    merged: boolean;
    head: { sha: string };
  };
  if (pull.state === "closed") {
    return `${nameOf(target)} was ${pull.merged ? "merged" : "closed without being merged"}`;
  }
  if (!target.checks) return null;
  const { check_runs: checks } = (await ask(
    `commits/${pull.head.sha}/check-runs?per_page=100`,
  )) as {
    check_runs: ReadonlyArray<{ name: string; status: string; conclusion: string | null }>;
  };
  if (checks.length === 0 || checks.some(({ status }) => status !== "completed")) return null;
  const red = checks.filter(
    ({ conclusion }) => !["success", "skipped", "neutral"].includes(conclusion ?? ""),
  );
  return red.length === 0
    ? `the checks of ${nameOf(target)} ended green`
    : `the checks of ${nameOf(target)} ended red: ${red.map(({ name }) => name).join(", ")}`;
}

/** What a chat's waits are for, or null when any of them is not T3's to wait for. */
async function targetsOf(
  folder: string,
  waits: ReadonlyArray<ProviderAdapterPendingWait>,
  repositories: (folder: string) => Promise<BoxRepositories>,
): Promise<ReadonlyArray<Target> | null> {
  const targets: Array<Target> = [];
  for (const wait of waits) {
    if ("until" in wait) {
      targets.push({ kind: "time", at: wait.until, prompt: wait.prompt });
      continue;
    }
    const found = outsideWait(wait.command);
    if (found === null || found.unnamed || found.branch) return null;
    if (found.seconds > 0) {
      targets.push({ kind: "time", at: wait.startedAt + found.seconds * 1000 });
      continue;
    }
    // A folder that is only in the box is one the chat made there, mostly of the same project.
    const goes = found.folder === null ? folder : NodePath.resolve(folder, found.folder);
    let known = await repositories(goes);
    if (known.own.size === 0) known = await repositories(folder);
    const repository = found.repository ?? (known.own.size === 1 ? [...known.own][0]! : null);
    if (repository === null || !(known.own.has(repository) || known.read.has(repository))) {
      return null;
    }
    for (const number of found.runs) targets.push({ kind: "run", repository, number });
    for (const pull of found.pulls) targets.push({ kind: "pull", repository, ...pull });
  }
  return targets;
}

export function makeOutsideWaits(options: {
  readonly file: string;
  readonly read: GitHubRead;
  readonly repositories?: typeof repositoriesOf;
}): OutsideWaitsShape {
  const { file, read, repositories = repositoriesOf } = options;
  const held = new Map<string, Held>(
    NodeFS.existsSync(file)
      ? Object.entries(JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, Held>)
      : [],
  );
  const persist = () => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(`${file}.new`, JSON.stringify(Object.fromEntries(held)), { mode: 0o600 });
    NodeFS.renameSync(`${file}.new`, file);
  };
  return {
    hold: Effect.fn("OutsideWaits.hold")(
      function* ({ threadId, folder, waits }) {
        const now = yield* Clock.currentTimeMillis;
        const targets = yield* asking(() => targetsOf(folder, waits, repositories));
        // What has ended already ends its command too, and that wakes the chat.
        const open = yield* Effect.filter(
          targets ?? [],
          (target) =>
            Effect.map(
              asking(() => endOf(read, target, now)),
              (end) => end === null,
            ),
          { concurrency: 4 },
        );
        if (open.length === 0) return false;
        held.set(threadId, { id: NodeCrypto.randomUUID(), targets: open });
        persist();
        return true;
      },
      (effect, { threadId }) =>
        Effect.catch(effect, (error) =>
          Effect.logWarning("A waiting chat keeps its box: T3 cannot wait in its place", {
            threadId,
            detail: error.message,
          }).pipe(Effect.as(false)),
        ),
    ),
    forget: (threadId) =>
      Effect.sync(() => {
        if (held.delete(threadId)) persist();
      }),
    ended: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const told: Array<{ threadId: string; id: string; text: string }> = [];
      for (const [threadId, { id, targets }] of held) {
        const ends = yield* Effect.forEach(
          targets,
          (target) =>
            asking(() => endOf(read, target, now)).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not look at what a chat waits for", {
                  threadId,
                  detail: error.message,
                }).pipe(Effect.as(null)),
              ),
            ),
          { concurrency: 4 },
        );
        const over = ends.filter((end) => end !== null);
        if (over.length === 0) continue;
        const open = targets.filter((_, at) => ends[at] === null).map(nameOf);
        const prompts = targets.flatMap((target, at) =>
          target.kind === "time" && target.prompt && ends[at] !== null ? [target.prompt] : [],
        );
        told.push({
          threadId,
          id,
          text: [
            `What you waited for: ${over.join("; ")}.`,
            ...(open.length > 0
              ? [`Not over yet: ${open.join(", ")}. Wait again if you need it.`]
              : []),
            "T3 waited in your place, so the command that waited was stopped and wrote no more output.",
            ...prompts,
          ].join("\n"),
        });
      }
      return told;
    }),
  };
}

export const layer = Layer.effect(
  OutsideWaits,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const { read } = yield* GitHubGateway.GitHubGateway;
    return makeOutsideWaits({ file: NodePath.join(stateDir, "outside-waits.json"), read });
  }),
);

/** Wakes each chat of which a wait is over. */
export const wakeEnded = Effect.gen(function* () {
  const waits = yield* OutsideWaits;
  const engine = yield* Orchestrator.OrchestratorV2;
  for (const one of yield* waits.ended) {
    const threadId = ThreadId.make(one.threadId);
    yield* Effect.gen(function* () {
      const thread = yield* engine.getThreadShell(threadId);
      if (thread !== null && thread.archivedAt === null) {
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:outside-wait:${one.id}`),
          threadId,
          messageId: MessageId.make(`message:outside-wait:${one.id}`),
          text: one.text,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "What this thread waited for is over",
            detail: one.text,
          },
          attachments: [],
          deliveryIntent: "auto",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* waits.forget(one.threadId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not wake a chat whose wait is over; trying again", {
          threadId,
          cause,
        }),
      ),
    );
  }
});

export const layerWaker = Layer.effectDiscard(
  forkParked(wakeEnded.pipe(Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever)),
);
