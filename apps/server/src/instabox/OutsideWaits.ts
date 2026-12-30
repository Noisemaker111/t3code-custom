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
import type { BoxWatchRequest, BoxWatchResponse } from "./BoxGateway.ts";
import { type BoxRepositories, repositoriesOf } from "./BoxGitHub.ts";
import { outsideWait } from "./outsideWait.ts";

type WaitSource = "hold" | "watch";

type Target =
  | {
      readonly kind: "run";
      readonly repository: string;
      readonly number: string;
      readonly source?: WaitSource | undefined;
    }
  | {
      readonly kind: "workflow";
      readonly repository: string;
      readonly workflow: string;
      readonly ref?: string | undefined;
      readonly dispatchedAt: number;
      /** Resolved once GitHub creates the workflow_dispatch run. */
      runId?: string | undefined;
      readonly source?: WaitSource | undefined;
    }
  | {
      readonly kind: "pull";
      readonly repository: string;
      readonly number: string;
      readonly checks: boolean;
      readonly source?: WaitSource | undefined;
    }
  | {
      readonly kind: "time";
      readonly at: number;
      readonly prompt?: string | undefined;
      readonly source?: WaitSource | undefined;
    };

interface Held {
  /** Names the message that ends it, so that one is never sent twice. */
  readonly id: string;
  readonly targets: ReadonlyArray<Target>;
}

export type WatchRunResult =
  | { readonly state: "watching" }
  | { readonly state: "completed"; readonly conclusion: string | null; readonly summary: string };

export interface OutsideWaitsShape {
  /** Takes over all a chat waits for. False, taking none, when any of it is not T3's to wait for. */
  readonly hold: (input: {
    readonly threadId: string;
    readonly folder: string;
    readonly waits: ReadonlyArray<ProviderAdapterPendingWait>;
  }) => Effect.Effect<boolean>;
  /** Registers an asynchronous watch on a specific GitHub Actions run. */
  readonly watchRun: (input: {
    readonly threadId: string;
    readonly repository: string;
    readonly runId: string;
  }) => Effect.Effect<WatchRunResult, CannotLook>;
  /** Registers an asynchronous watch on a dispatched GitHub workflow. */
  readonly watchWorkflow: (input: {
    readonly threadId: string;
    readonly repository: string;
    readonly workflow: string;
    readonly ref?: string | undefined;
    readonly dispatchedAt?: number | undefined;
  }) => Effect.Effect<{ readonly state: "watching" }>;
  readonly forget: (threadId: string) => Effect.Effect<void>;
  /** Removes only targets that completed for this wake, keeping any still-running watches. */
  readonly acknowledge: (threadId: string, id: string) => Effect.Effect<void>;
  /** Drops watches for threads that no longer exist or have been archived. */
  readonly prune: (
    shouldDrop: (threadId: string) => Effect.Effect<boolean>,
  ) => Effect.Effect<number>;
  /** The chats of which a wait has ended, with what to tell each. */
  readonly ended: Effect.Effect<
    ReadonlyArray<{ readonly threadId: string; readonly id: string; readonly text: string }>
  >;
}

export const OutsideWaits = Context.Reference<OutsideWaitsShape>("@t3tools/server/OutsideWaits", {
  defaultValue: () => ({
    hold: () => Effect.succeed(false),
    watchRun: () => Effect.succeed({ state: "watching" as const }),
    watchWorkflow: () => Effect.succeed({ state: "watching" as const }),
    forget: () => Effect.void,
    acknowledge: () => Effect.void,
    prune: () => Effect.succeed(0),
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
class GitHubReadError extends Schema.TaggedError<GitHubReadError>()("GitHubReadError", {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
const isGitHubReadError = Schema.is(GitHubReadError);
const PERMANENT_GITHUB_STATUSES = new Set([404, 410, 422]);
const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_ID_PATTERN = /^\d+$/;
const isValidRepositorySlug = (repository: string): boolean =>
  REPOSITORY_SLUG_PATTERN.test(repository) &&
  !repository.split("/").some((part) => part === "." || part === "..");
const isValidWorkflowSlug = (workflow: string): boolean => {
  const trimmed = workflow.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !trimmed.includes("..") &&
    !trimmed.includes("\0") &&
    /^[A-Za-z0-9_.-]+$/.test(trimmed)
  );
};
const asking = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new CannotLook({ cause }) });

const LOOK_EVERY = "10 seconds";
/** How long to wait for GitHub to create a run after a workflow_dispatch before expiring the watch. */
const WORKFLOW_APPEAR_TIMEOUT_MS = 5 * 60_000;
const WORKFLOW_CLOCK_SKEW_MS = 15_000;

const nameOf = (target: Target) =>
  target.kind === "time"
    ? `the time ${DateTime.formatIso(DateTime.makeUnsafe(target.at)).slice(0, 16)}Z`
    : target.kind === "workflow"
      ? target.runId !== undefined
        ? `https://github.com/${target.repository}/actions/runs/${target.runId}`
        : `workflow ${target.workflow} in ${target.repository}`
      : `https://github.com/${target.repository}/${target.kind === "run" ? "actions/runs" : "pull"}/${target.number}`;

const targetKey = (target: Target): string => {
  if (target.kind === "run") return `run:${target.repository}:${target.number}`;
  if (target.kind === "workflow") {
    return `workflow:${target.repository}:${target.workflow}:${target.ref ?? ""}:${target.runId ?? target.dispatchedAt}`;
  }
  if (target.kind === "pull") return `pull:${target.repository}:${target.number}:${target.checks}`;
  return `time:${target.at}:${target.prompt ?? ""}`;
};

interface WorkflowRunSummary {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly head_branch?: string | null;
  readonly head_sha?: string | null;
  readonly created_at?: string | null;
}

/** How a target ended, or null while it goes on. Throws when GitHub does not say. */
async function endOf(
  read: GitHubRead,
  target: Target,
  now: number,
  onMutated?: () => void,
): Promise<string | null> {
  if (target.kind === "time") return now >= target.at ? `${nameOf(target)} has come` : null;
  if (!isValidRepositorySlug(target.repository)) {
    return `invalid repository slug "${target.repository}" for ${nameOf(target)}`;
  }
  if (target.kind === "workflow" && !isValidWorkflowSlug(target.workflow)) {
    return `invalid workflow slug "${target.workflow}" for ${nameOf(target)}`;
  }
  const ask = async (path: string) => {
    const answer = await read(`/repos/${target.repository}/${path}`);
    if (answer.status !== 200) {
      throw new GitHubReadError({
        status: answer.status,
        detail: `GitHub answered ${answer.status} for ${nameOf(target)}`,
      });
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
  if (target.kind === "workflow") {
    if (target.runId !== undefined) {
      const run = (await ask(`actions/runs/${target.runId}`)) as {
        status: string;
        conclusion: string | null;
      };
      return run.status === "completed"
        ? `https://github.com/${target.repository}/actions/runs/${target.runId} (${target.workflow}) ended: ${run.conclusion}`
        : null;
    }
    const { workflow_runs: runs = [] } = (await ask(
      `actions/workflows/${encodeURIComponent(target.workflow)}/runs?event=workflow_dispatch&per_page=10`,
    )) as { workflow_runs?: ReadonlyArray<WorkflowRunSummary> };
    const candidates = runs.filter((run) => {
      const created = run.created_at ? Date.parse(run.created_at) : 0;
      return created >= target.dispatchedAt - WORKFLOW_CLOCK_SKEW_MS;
    });
    const matched =
      (target.ref !== undefined
        ? candidates.find(
            (run) =>
              run.head_branch === target.ref ||
              (typeof run.head_sha === "string" && run.head_sha.startsWith(target.ref!)),
          )
        : undefined) ?? candidates.at(-1);
    if (matched !== undefined) {
      target.runId = String(matched.id);
      onMutated?.();
      return matched.status === "completed"
        ? `https://github.com/${target.repository}/actions/runs/${matched.id} (${target.workflow}) ended: ${matched.conclusion}`
        : null;
    }
    if (now - target.dispatchedAt > WORKFLOW_APPEAR_TIMEOUT_MS) {
      return `no run appeared for ${nameOf(target)} within 5 minutes`;
    }
    return null;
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
      targets.push({ kind: "time", at: wait.until, prompt: wait.prompt, source: "hold" });
      continue;
    }
    const found = outsideWait(wait.command);
    if (found === null || found.unnamed || found.branch) return null;
    if (found.seconds > 0) {
      targets.push({ kind: "time", at: wait.startedAt + found.seconds * 1000, source: "hold" });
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
    for (const number of found.runs) {
      targets.push({ kind: "run", repository, number, source: "hold" });
    }
    for (const pull of found.pulls) {
      targets.push({ kind: "pull", repository, ...pull, source: "hold" });
    }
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
  /** Targets reported as completed for each thread's current wake id, so acknowledge keeps still-open watches. */
  const completedByWake = new Map<string, ReadonlySet<string>>();
  const persist = () => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(`${file}.new`, JSON.stringify(Object.fromEntries(held)), { mode: 0o600 });
    NodeFS.renameSync(`${file}.new`, file);
  };
  const mergeTarget = (threadId: string, next: Target) => {
    const existing = held.get(threadId);
    const existingTargets = existing?.targets ?? [];
    const duplicate = existingTargets.some((one) => {
      if (one.kind !== next.kind) return false;
      if (one.kind === "run" && next.kind === "run") {
        return one.repository === next.repository && one.number === next.number;
      }
      if (one.kind === "workflow" && next.kind === "workflow") {
        return (
          one.repository === next.repository &&
          one.workflow === next.workflow &&
          one.ref === next.ref &&
          Math.abs(one.dispatchedAt - next.dispatchedAt) < 10_000
        );
      }
      return targetKey(one) === targetKey(next);
    });
    if (duplicate) return;
    held.set(threadId, {
      id: existing?.id ?? NodeCrypto.randomUUID(),
      targets: [...existingTargets, next],
    });
    persist();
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
        const existingWatches = (held.get(threadId)?.targets ?? []).filter(
          (target) => target.source === "watch",
        );
        held.set(threadId, {
          id: NodeCrypto.randomUUID(),
          targets: [...existingWatches, ...open],
        });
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
    watchRun: Effect.fn("OutsideWaits.watchRun")(function* ({ threadId, repository, runId }) {
      const repo = repository.toLowerCase();
      if (!isValidRepositorySlug(repo)) {
        return yield* new CannotLook({
          cause: new Error(`Invalid repository slug: ${repository}`),
        });
      }
      if (!RUN_ID_PATTERN.test(runId)) {
        return yield* new CannotLook({ cause: new Error(`Invalid run id: ${runId}`) });
      }
      const answer = yield* asking(async () => {
        const res = await read(`/repos/${repo}/actions/runs/${runId}`);
        if (res.status !== 200) {
          throw new GitHubReadError({
            status: res.status,
            detail: `GitHub answered ${res.status} for https://github.com/${repo}/actions/runs/${runId}`,
          });
        }
        return JSON.parse(String(res.body)) as { status: string; conclusion: string | null };
      });
      if (answer.status === "completed") {
        return {
          state: "completed" as const,
          conclusion: answer.conclusion,
          summary: `https://github.com/${repo}/actions/runs/${runId} ended: ${answer.conclusion}`,
        };
      }
      mergeTarget(threadId, { kind: "run", repository: repo, number: runId, source: "watch" });
      return { state: "watching" as const };
    }),
    watchWorkflow: Effect.fn("OutsideWaits.watchWorkflow")(function* ({
      threadId,
      repository,
      workflow,
      ref,
      dispatchedAt,
    }) {
      const repo = repository.toLowerCase();
      if (!isValidRepositorySlug(repo) || !isValidWorkflowSlug(workflow)) {
        yield* Effect.logWarning("Ignoring outside workflow watch with invalid slug", {
          threadId,
          repository,
          workflow,
        });
        return { state: "watching" as const };
      }
      const now = yield* Clock.currentTimeMillis;
      mergeTarget(threadId, {
        kind: "workflow",
        repository: repo,
        workflow,
        ref,
        dispatchedAt: dispatchedAt ?? now,
        source: "watch",
      });
      return { state: "watching" as const };
    }),
    forget: (threadId) =>
      Effect.sync(() => {
        completedByWake.delete(threadId);
        if (held.delete(threadId)) persist();
      }),
    acknowledge: (threadId, id) =>
      Effect.sync(() => {
        const entry = held.get(threadId);
        if (entry === undefined || entry.id !== id) return;
        const doneKeys = completedByWake.get(threadId);
        completedByWake.delete(threadId);
        // Any remaining async watches stay active; held-command targets end together as before.
        const remaining =
          doneKeys === undefined
            ? []
            : entry.targets.filter(
                (target) => target.source === "watch" && !doneKeys.has(targetKey(target)),
              );
        if (remaining.length === 0) held.delete(threadId);
        else held.set(threadId, { id: NodeCrypto.randomUUID(), targets: remaining });
        persist();
      }),
    prune: Effect.fn("OutsideWaits.prune")(function* (shouldDrop) {
      let removed = 0;
      for (const threadId of Array.from(held.keys())) {
        const drop = yield* shouldDrop(threadId).pipe(Effect.orElseSucceed(() => false));
        if (!drop) continue;
        completedByWake.delete(threadId);
        if (held.delete(threadId)) removed += 1;
      }
      if (removed > 0) persist();
      return removed;
    }),
    ended: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const told: Array<{ threadId: string; id: string; text: string }> = [];
      for (const [threadId, { id, targets }] of held) {
        let mutated = false;
        const ends = yield* Effect.forEach(
          targets,
          (target) =>
            asking(() => endOf(read, target, now, () => void (mutated = true))).pipe(
              Effect.catch((error) => {
                const status = isGitHubReadError(error.cause) ? error.cause.status : undefined;
                if (status !== undefined && PERMANENT_GITHUB_STATUSES.has(status)) {
                  return Effect.logWarning(
                    "Ending outside wait after permanent GitHub error",
                    { threadId, status, detail: error.message },
                  ).pipe(
                    Effect.as(
                      `${nameOf(target)} could not be checked (GitHub answered ${status})`,
                    ),
                  );
                }
                if (
                  target.kind === "workflow" &&
                  target.runId === undefined &&
                  now - target.dispatchedAt > WORKFLOW_APPEAR_TIMEOUT_MS
                ) {
                  return Effect.logWarning(
                    "Expiring workflow watch after appear timeout during read errors",
                    { threadId, detail: error.message },
                  ).pipe(
                    Effect.as(`no run appeared for ${nameOf(target)} within 5 minutes`),
                  );
                }
                return Effect.logWarning("Could not look at what a chat waits for", {
                  threadId,
                  detail: error.message,
                }).pipe(Effect.as(null));
              }),
            ),
          { concurrency: 4 },
        );
        if (mutated) persist();
        const over = ends.filter((end) => end !== null);
        if (over.length === 0) continue;
        const doneKeys = new Set<string>();
        let hadHeldCommand = false;
        targets.forEach((target, at) => {
          if (ends[at] !== null) {
            doneKeys.add(targetKey(target));
            if (target.source !== "watch") hadHeldCommand = true;
          }
        });
        completedByWake.set(threadId, doneKeys);
        const open = targets.filter((_, at) => ends[at] === null).map(nameOf);
        const prompts = targets.flatMap((target, at) =>
          target.kind === "time" && target.prompt && ends[at] !== null ? [target.prompt] : [],
        );
        const stillWatching = targets.some(
          (target, at) => ends[at] === null && target.source === "watch",
        );
        told.push({
          threadId,
          id,
          text: [
            `What you waited for: ${over.join("; ")}.`,
            ...(open.length > 0
              ? [
                  stillWatching
                    ? `Still watching: ${open.join(", ")}.`
                    : `Not over yet: ${open.join(", ")}. Wait again if you need it.`,
                ]
              : []),
            ...(hadHeldCommand
              ? [
                  "T3 waited in your place, so the command that waited was stopped and wrote no more output.",
                ]
              : []),
            ...prompts,
          ].join("\n"),
        });
      }
      return told;
    }),
  };
}

export const handleWatchRequest =
  (waits: OutsideWaitsShape) =>
  async (request: BoxWatchRequest): Promise<BoxWatchResponse> => {
    if (request.kind === "run") {
      const result = await Effect.runPromise(
        waits.watchRun({
          threadId: request.threadId,
          repository: request.repository,
          runId: request.runId,
        }),
      );
      if (result.state === "completed") {
        return {
          status: result.conclusion === "success" ? 200 : 201,
          body: `${result.summary}\n`,
        };
      }
      return {
        status: 202,
        body: `T3 is watching https://github.com/${request.repository}/actions/runs/${request.runId} asynchronously and will wake this thread when it finishes. Continue other work or end your turn; do not sleep or poll.\n`,
      };
    }
    await Effect.runPromise(
      waits.watchWorkflow({
        threadId: request.threadId,
        repository: request.repository,
        workflow: request.workflow,
        ref: request.ref,
      }),
    );
    return {
      status: 202,
      body: `T3 is watching workflow ${request.workflow} in ${request.repository} asynchronously and will wake this thread when it finishes.\n`,
    };
  };

export const layer = Layer.effect(
  OutsideWaits,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const { read, gateway } = yield* GitHubGateway.GitHubGateway;
    const waits = makeOutsideWaits({ file: NodePath.join(stateDir, "outside-waits.json"), read });
    if (!GitHubGateway.isGatewayError(gateway)) {
      gateway.onWatch(handleWatchRequest(waits));
    }
    return waits;
  }),
);

/** Wakes each chat of which a wait is over, and prunes waits for deleted/archived threads. */
export const wakeEnded = Effect.gen(function* () {
  const waits = yield* OutsideWaits;
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* waits.prune((threadId) =>
    engine.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.map(
        (thread) => thread === null || thread.archivedAt !== null || thread.deletedAt !== null,
      ),
      Effect.orElseSucceed(() => false),
    ),
  );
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
      yield* waits.acknowledge(one.threadId, one.id);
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
