/**
 * Wakes a thread when a run it started elsewhere ends: a `t3_thread_launch` with
 * `notifyOnCompletion`, and every `t3_thread_send` to an agent's thread, here or
 * in a linked environment. Each watch is saved until its notice is posted, so a
 * restart follows it again and a lost link is retried.
 */
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

const Watch = Schema.Struct({
  callerId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  projectId: Schema.optional(ProjectId),
  /** Absent for a thread on this server. */
  environmentId: Schema.optional(EnvironmentId),
  link: Schema.optional(Schema.String),
});
export type Watch = typeof Watch.Type;
const WatchList = Schema.fromJsonString(Schema.Array(Watch));
const decodeWatches = Schema.decodeEffect(WatchList);
const encodeWatches = Schema.encodeEffect(WatchList);

/** One wait on the thread; a run longer than this is simply waited on again. */
const LOCAL_WAIT_MS = 10 * 60 * 1_000;
const RETRY_MAX = Duration.minutes(5);

const keyOf = (watch: Watch) => `${watch.environmentId ?? "here"}:${watch.threadId}:${watch.runId}`;

export class LaunchWatches extends Context.Service<
  LaunchWatches,
  {
    /** Wakes `callerId` once when the run ends. Watching the same run again is a no-op. */
    readonly watch: (watch: Watch) => Effect.Effect<void>;
    /**
     * After a `t3_thread_send` that started or queued a run: watches it, unless the
     * target is a person's thread (a worker reporting back must not be woken by it)
     * or already watches the sender.
     */
    readonly watchSend: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId | undefined,
      sent: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly delivery: string;
        readonly taskId?: string | undefined;
        readonly link?: string | undefined;
      },
    ) => Effect.Effect<void>;
    /** Follows every saved watch. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/LaunchWatches") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  const followers = yield* Scope.Scope;
  const file = path.join(stateDir, "launch-watches.json");
  const writing = yield* Semaphore.make(1);

  const open = new Map<string, Watch>(
    (yield* fileSystem.readFileString(file).pipe(
      Effect.flatMap(decodeWatches),
      Effect.catch((error) =>
        fileSystem.exists(file).pipe(
          Effect.flatMap((exists) =>
            exists ? Effect.logError("launch-watches.unreadable", { file, error }) : Effect.void,
          ),
          Effect.orElseSucceed(() => undefined),
          Effect.as([] as ReadonlyArray<Watch>),
        ),
      ),
    )).map((watch) => [keyOf(watch), watch] as const),
  );

  const save = writing.withPermit(
    Effect.suspend(() => encodeWatches([...open.values()])).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) => Effect.logError("launch-watches.save-failed", cause)),
    ),
  );

  /** How this server reaches a linked thread for `callerId`, also after a restart. */
  const callerScope = Effect.fn("LaunchWatches.callerScope")(function* (callerId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(callerId, []);
    return {
      environmentId: hereId,
      requestNamespace: `launch-watch:${callerId}`,
      thread: {
        threadId: callerId,
        providerSessionId: `launch-watch:${callerId}`,
        providerInstanceId: thread.providerInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    } satisfies McpInvocationContext.McpThreadInvocationScope;
  });

  /** The run's outcome, or "gone" when its thread or run no longer exists. */
  const ended = Effect.fn("LaunchWatches.ended")(
    function* (watch: Watch) {
      const wait = {
        threadId: watch.threadId,
        runId: watch.runId,
        untilDelegatedWorkSettled: true,
      };
      if (watch.environmentId === undefined) {
        if (watch.projectId === undefined) return "gone";
        const result = yield* threads.waitForThread({
          ...wait,
          projectId: watch.projectId,
          timeoutMs: LOCAL_WAIT_MS,
        });
        const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
        return run == null ? undefined : runOutcome(run);
      }
      const scope = yield* callerScope(watch.callerId);
      const result = yield* forwarding.waitForThread(scope, watch.environmentId, {
        ...wait,
        timeoutMs: 45_000,
      });
      return result.timedOut ? undefined : (result.resultRun?.status ?? result.status);
    },
    (effect, watch) =>
      effect.pipe(
        Effect.catch((error) =>
          "code" in error && (error.code === "thread_not_found" || error.code === "run_not_found")
            ? Effect.succeed("gone")
            : Effect.logWarning("launch-watches.wait-failed", { watch, error }).pipe(
                Effect.andThen(Effect.fail(error)),
              ),
        ),
        // About a week of an unreachable machine at the capped delay.
        Effect.retry({
          times: 2_000,
          schedule: Schedule.exponential(Duration.seconds(2)).pipe(
            Schedule.modifyDelay(({ duration }) =>
              Effect.succeed(Duration.min(duration, RETRY_MAX)),
            ),
          ),
        }),
        Effect.repeat({
          while: (status) => status === undefined,
          schedule: Schedule.spaced("1 second"),
        }),
      ),
  );

  const notify = Effect.fn("LaunchWatches.notify")(function* (watch: Watch, status: string) {
    const { thread: caller } = yield* threads.getThreadRecords(watch.callerId, []);
    if (status === "gone" || caller.deletedAt !== null || caller.archivedAt !== null) return;
    const key = keyOf(watch);
    const where = watch.environmentId === undefined ? "" : ` environmentId ${watch.environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: watch.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${watch.link ?? watch.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${watch.threadId}${where}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const following = new Set<string>();
  const follow = (watch: Watch) =>
    Effect.suspend(() => {
      const key = keyOf(watch);
      if (following.has(key)) return Effect.void;
      following.add(key);
      return ended(watch).pipe(
        Effect.flatMap((status) => notify(watch, status ?? "gone")),
        Effect.andThen(
          Effect.suspend(() => {
            open.delete(key);
            return save;
          }),
        ),
        // A shutdown interrupts and leaves the watch saved for the next start.
        Effect.catch((error) => Effect.logError("launch-watches.follow-failed", { watch, error })),
        Effect.ensuring(Effect.sync(() => following.delete(key))),
        Effect.forkIn(followers),
        Effect.asVoid,
      );
    });

  const watch: LaunchWatches["Service"]["watch"] = (entry) =>
    Effect.suspend(() => {
      open.set(keyOf(entry), entry);
      return save.pipe(Effect.andThen(follow(entry)));
    });

  const watchSend: LaunchWatches["Service"]["watchSend"] = Effect.fn("LaunchWatches.watchSend")(
    function* (scope, environmentId, sent) {
      const callerId = scope.thread?.threadId;
      if (
        callerId === undefined ||
        callerId === sent.threadId ||
        sent.taskId !== undefined ||
        (sent.delivery !== "started" && sent.delivery !== "queued")
      )
        return;
      for (const other of open.values()) {
        if (other.callerId === sent.threadId && other.threadId === callerId) return;
      }
      const target =
        environmentId === undefined
          ? yield* threads.getThreadRecords(sent.threadId, []).pipe(Effect.map((r) => r.thread))
          : (yield* forwarding.readThread(scope, environmentId, {
              threadId: sent.threadId,
              limit: 1,
            })).thread;
      if (target.createdBy !== "agent") return;
      yield* watch({
        callerId,
        threadId: sent.threadId,
        runId: sent.runId,
        ...("projectId" in target ? { projectId: target.projectId } : {}),
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(sent.link === undefined ? {} : { link: sent.link }),
      });
    },
    // The message was sent; a failed watch must not turn that into an error.
    Effect.catchCause((cause) => Effect.logError("launch-watches.watch-send-failed", cause)),
  );

  const start: LaunchWatches["Service"]["start"] = () =>
    forkParked(Effect.suspend(() => Effect.forEach([...open.values()], follow, { discard: true })));

  return LaunchWatches.of({ watch, watchSend, start });
});

export const layer = Layer.effect(LaunchWatches, make);
