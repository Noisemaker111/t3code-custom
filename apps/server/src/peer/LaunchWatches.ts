/**
 * Wakes a thread when a launched or messaged agent run ends, unless suppressed by
 * `notifyOnCompletion: false` or an external alert owner (e.g. `hq alert`).
 * Keeps at most one watch per `(callerId, threadId)` and drops stale notices.
 */
import * as NodeOS from "node:os";
import {
  CommandId,
  EnvironmentId,
  isJonLabEnabled,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
import * as ServerSettings from "../serverSettings.ts";
import {
  decideWatchSend,
  EMPTY_EXTERNAL_WATCHERS,
  isExternallyWatched,
  isPausedOnPullRequest,
  launchNoticeText,
  parseExternalWatchers,
  replaceWatchesForPair,
  shouldNotifyLaunchWatch,
  unwatchPair,
} from "./launchWatchPolicy.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

const Watch = Schema.Struct({
  callerId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  projectId: Schema.optional(ProjectId),
  /** Absent for a thread on this server. */
  environmentId: Schema.optional(EnvironmentId),
  link: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.Literals(["launch", "send"])),
  /** Its run ended with a pull request still merging, so the newest run is followed instead. */
  paused: Schema.optional(Schema.Boolean),
});
export type Watch = typeof Watch.Type;
const WatchList = Schema.fromJsonString(Schema.Array(Watch));
const decodeWatches = Schema.decodeEffect(WatchList);
const encodeWatches = Schema.encodeEffect(WatchList);

/** One wait on the thread; a run longer than this is simply waited on again. */
const LOCAL_WAIT_MS = 10 * 60 * 1_000;
/** How often a thread paused on its pull request is looked at again. */
const PAUSED_POLL = Duration.seconds(15);
/** A report this recent already tells the launcher how the run ended. */
const JUST_REPORTED_MS = 5 * 60 * 1_000;
const RETRY_MAX = Duration.minutes(5);
const MAX_WATCH_PROMPT_CHARS = 4_000;
const MAX_DETAIL_SECTION_CHARS = 7_500;

const trimBounded = (value: string | undefined, maxChars: number): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
};

const linkTitle = (link: string | undefined): string | undefined => {
  const match = /^\[([^\]]+)\]\([^)]+\)$/.exec(link?.trim() ?? "");
  return match?.[1]?.trim() || undefined;
};

const outcomeVerb = (status: string): string => {
  if (status === "completed") return "finished";
  if (status === "failed") return "failed";
  if (status === "cancelled" || status === "interrupted") return "stopped";
  return status;
};

const formatWatchNotificationDetail = (input: {
  readonly target: string;
  readonly prompt?: string | undefined;
  readonly reply?: string | undefined;
}): string => {
  const sections: Array<string> = [`Target: ${input.target}`];
  const prompt = trimBounded(input.prompt, MAX_DETAIL_SECTION_CHARS);
  if (prompt !== undefined) sections.push(`Sent:\n${prompt}`);
  const reply = trimBounded(input.reply, MAX_DETAIL_SECTION_CHARS);
  if (reply !== undefined) sections.push(`Reply:\n${reply}`);
  return sections.join("\n\n");
};

const keyOf = (watch: Watch) => `${watch.environmentId ?? "here"}:${watch.threadId}:${watch.runId}`;

const ExternalWatchersConfig = Config.all({
  externalWatchersFile: Config.String("T3CODE_EXTERNAL_WATCHERS_FILE").pipe(Config.withDefault("")),
  hqOwnersFile: Config.String("HQ_OWNERS_FILE").pipe(Config.withDefault("")),
  hqAlertOff: Config.String("HQ_ALERT_OFF").pipe(Config.withDefault("")),
});

export class LaunchWatches extends Context.Service<
  LaunchWatches,
  {
    /**
     * Wakes `callerId` once when the run ends. Replaces any older watch for
     * `(callerId, threadId)`, and skips when an external alert owner already
     * covers `(callerId, threadId)`.
     */
    readonly watch: (watch: Watch) => Effect.Effect<void>;
    /** Removes any open watches from `callerId` to `threadId`. */
    readonly unwatch: (callerId: ThreadId, threadId: ThreadId) => Effect.Effect<void>;
    /**
     * After a `t3_thread_send` that started or queued a run: watches it, unless
     * `notifyOnCompletion === false`, an external alert owner already watches it,
     * the target is a person's thread, or the target already watches the sender.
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
      notifyOnCompletion?: boolean | undefined,
      prompt?: string | undefined,
    ) => Effect.Effect<void>;
    /** Follows every saved watch (pruning externally watched and duplicate entries first). */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/LaunchWatches") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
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

  const readExternalWatchers = Effect.fn("LaunchWatches.readExternalWatchers")(
    function* () {
      const env = yield* ExternalWatchersConfig;
      if (env.hqAlertOff === "1") {
        return { watchers: EMPTY_EXTERNAL_WATCHERS, alertOff: true };
      }
      const explicit = env.externalWatchersFile.trim() || env.hqOwnersFile.trim();
      const watchersFile =
        explicit.length > 0 ? explicit : path.join(NodeOS.homedir(), ".cache", "hq", "owners.json");
      const watchers = yield* fileSystem.readFileString(watchersFile).pipe(
        Effect.map(parseExternalWatchers),
        Effect.orElseSucceed(() => EMPTY_EXTERNAL_WATCHERS),
      );
      return { watchers, alertOff: false };
    },
    Effect.orElseSucceed(() => ({ watchers: EMPTY_EXTERNAL_WATCHERS, alertOff: false })),
  );

  const checkExternallyWatched = Effect.fn("LaunchWatches.checkExternallyWatched")(function* (
    callerId: ThreadId,
    threadId: ThreadId,
  ) {
    const { watchers, alertOff } = yield* readExternalWatchers();
    return isExternallyWatched(watchers, callerId, threadId, { alertOff });
  });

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

  const readRemote = Effect.fn("LaunchWatches.readRemote")(function* (
    watch: Watch,
    environmentId: EnvironmentId,
  ) {
    const scope = yield* callerScope(watch.callerId);
    return yield* forwarding.readThread(scope, environmentId, {
      threadId: watch.threadId,
      limit: 8,
    });
  });

  const newestRunOf = Effect.fn("LaunchWatches.newestRunOf")(function* (watch: Watch) {
    if (watch.environmentId !== undefined) {
      const { thread } = yield* readRemote(watch, watch.environmentId);
      return thread.latestRunId ?? undefined;
    }
    const { runs } = yield* threads.getThreadRecords(watch.threadId, ["runs"]);
    return runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id;
  });

  const pausedOnPullRequest = Effect.fn("LaunchWatches.pausedOnPullRequest")(function* (
    watch: Watch,
    run: { readonly id: RunId; readonly status: string },
  ) {
    if (run.status !== "completed") return false;
    if (watch.environmentId !== undefined) {
      const { thread, items } = yield* readRemote(watch, watch.environmentId);
      const reply = items.findLast(
        (item) => item.type === "assistant_message" && (item.text ?? "").trim().length > 0,
      )?.text;
      return isPausedOnPullRequest({
        status: run.status,
        reply: reply ?? undefined,
        watchesPullRequest: (thread.pullRequests ?? []).some((link) => link.watching),
      });
    }
    const { thread } = yield* threads.getThreadRecords(watch.threadId, []);
    const watchesPullRequest = visibleThreadPullRequests(thread.pullRequests ?? []).some(
      (link) => link.watch !== undefined,
    );
    if (!watchesPullRequest) return false;
    const { messages } = yield* threads.getThreadRecords(watch.threadId, ["messages"], {
      messageRoles: ["assistant"],
      messageRunIds: [run.id],
    });
    const reply = messages.findLast((message) => message.text.trim().length > 0)?.text;
    return isPausedOnPullRequest({ status: run.status, reply, watchesPullRequest });
  });

  /** Keeps following a paused thread; false when nobody waits for it any more. */
  const keepFollowing = Effect.fn("LaunchWatches.keepFollowing")(function* (key: string) {
    const current = open.get(key);
    if (current === undefined) return false;
    if (current.paused !== true) {
      open.set(key, { ...current, paused: true });
      yield* save;
    }
    yield* Effect.sleep(PAUSED_POLL);
    return true;
  });

  /** True when the thread wrote to `callerId` just now, so a notice that it ended repeats it. */
  const justReported = Effect.fn("LaunchWatches.justReported")(function* (watch: Watch) {
    const now = yield* Clock.currentTimeMillis;
    const { messages } = yield* threads.getThreadRecords(watch.callerId, ["messages"], {
      messageRoles: ["user"],
    });
    return messages.some(
      (message) =>
        (message.senderThreadId ?? message.linkedSender?.threadId) === watch.threadId &&
        now - DateTime.toEpochMillis(message.createdAt) <= JUST_REPORTED_MS,
    );
  });

  /** The run's outcome and settled run id, or "gone" when its thread or run no longer exists. */
  const ended = Effect.fn("LaunchWatches.ended")(
    function* (watch: Watch) {
      const key = keyOf(watch);
      const newest = open.get(key)?.paused === true ? yield* newestRunOf(watch) : undefined;
      const wait = {
        threadId: watch.threadId,
        runId: newest ?? watch.runId,
        untilDelegatedWorkSettled: true,
      };
      if (watch.environmentId === undefined) {
        if (watch.projectId === undefined) {
          return { status: "gone", settledRunId: watch.runId as string };
        }
        const result = yield* threads.waitForThread({
          ...wait,
          projectId: watch.projectId,
          timeoutMs: LOCAL_WAIT_MS,
        });
        const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
        if (run == null) return undefined;
        const status = runOutcome(run);
        if (yield* pausedOnPullRequest(watch, { id: run.id, status })) {
          return (yield* keepFollowing(key))
            ? undefined
            : { status: "gone", settledRunId: run.id as string };
        }
        return { status, settledRunId: run.id as string };
      }
      const scope = yield* callerScope(watch.callerId);
      const result = yield* forwarding.waitForThread(scope, watch.environmentId, {
        ...wait,
        timeoutMs: 45_000,
      });
      if (result.timedOut) return undefined;
      const status = result.resultRun?.status ?? result.status;
      const settledRun = result.resultRun?.runId ?? wait.runId;
      if (yield* pausedOnPullRequest(watch, { id: settledRun, status })) {
        return (yield* keepFollowing(key))
          ? undefined
          : { status: "gone", settledRunId: settledRun as string };
      }
      return { status, settledRunId: settledRun as string };
    },
    (effect, watch) =>
      effect.pipe(
        Effect.catch((error) =>
          "code" in error && (error.code === "thread_not_found" || error.code === "run_not_found")
            ? Effect.succeed({ status: "gone", settledRunId: watch.runId as string })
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
          while: (outcome) => outcome === undefined,
          schedule: Schedule.spaced("1 second"),
        }),
      ),
  );

  const readLocalTargetState = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map(({ thread, runs }) => {
        let latestRunId: string | undefined = undefined;
        let maxOrdinal = -1;
        for (const run of runs) {
          if (run.ordinal >= maxOrdinal) {
            maxOrdinal = run.ordinal;
            latestRunId = run.id;
          }
        }
        const targetSettledOrGone =
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.settledOverride === "settled" ||
          (thread.settledOverride !== "active" && thread.settledAt !== null);
        return { latestRunId, targetSettledOrGone };
      }),
      Effect.orElseSucceed(() => ({
        latestRunId: undefined as string | undefined,
        targetSettledOrGone: false,
      })),
    );

  const readTargetSnapshot = Effect.fn("LaunchWatches.readTargetSnapshot")(function* (
    watch: Watch,
    settledRunId: string,
  ) {
    if (watch.environmentId === undefined) {
      const records = yield* threads.getThreadRecords(watch.threadId, ["messages", "runs"]);
      const run =
        records.runs?.find((candidate) => candidate.id === settledRunId) ??
        records.runs?.find((candidate) => candidate.id === watch.runId);
      const messages = records.messages ?? [];
      const promptMessage =
        run?.userMessageId === undefined
          ? messages.findLast(
              (message) =>
                message.role === "user" &&
                (message.runId === settledRunId || message.runId === watch.runId),
            )
          : messages.find((message) => message.id === run.userMessageId);
      const replyForRun = messages.findLast(
        (message) =>
          message.role === "assistant" &&
          (message.runId === settledRunId || message.runId === watch.runId) &&
          message.text.trim().length > 0,
      );
      const latestReply =
        replyForRun ??
        messages.findLast(
          (message) => message.role === "assistant" && message.text.trim().length > 0,
        );
      return {
        title: records.thread.title.trim() || undefined,
        prompt: promptMessage?.text.trim() || undefined,
        reply: latestReply?.text.trim() || undefined,
        finalMessage: replyForRun?.text,
      };
    }
    const read = yield* readRemote(watch, watch.environmentId);
    let reply: string | undefined;
    let prompt: string | undefined;
    for (let index = read.items.length - 1; index >= 0; index -= 1) {
      const item = read.items[index];
      if (!item || typeof item !== "object") continue;
      const text = "text" in item && typeof item.text === "string" ? item.text.trim() : "";
      if (!text) continue;
      const type = "type" in item && typeof item.type === "string" ? item.type : "";
      if (reply === undefined && type === "assistant_message") reply = text;
      else if (prompt === undefined && type === "user_message") prompt = text;
      if (reply !== undefined && prompt !== undefined) break;
    }
    return {
      title: read.thread.title.trim() || undefined,
      prompt,
      reply: reply ?? (read.latestActivity?.trim() || undefined),
      finalMessage: reply,
    };
  });

  const notify = Effect.fn("LaunchWatches.notify")(function* (
    watch: Watch,
    outcome: { readonly status: string; readonly settledRunId: string },
  ) {
    const { status, settledRunId } = outcome;
    const key = keyOf(watch);
    const { thread: caller } = yield* threads.getThreadRecords(watch.callerId, []);
    const externallyWatched = yield* checkExternallyWatched(watch.callerId, watch.threadId);
    const targetState =
      watch.environmentId === undefined
        ? yield* readLocalTargetState(watch.threadId)
        : { latestRunId: undefined, targetSettledOrGone: false };
    const alreadyReported =
      status === "completed" &&
      (yield* justReported(watch).pipe(Effect.orElseSucceed(() => false)));
    if (
      !shouldNotifyLaunchWatch({
        status,
        callerDeletedOrArchived: caller.deletedAt !== null || caller.archivedAt !== null,
        stillOpen: open.has(key),
        externallyWatched,
        latestRunId: targetState.latestRunId,
        watchRunId: settledRunId,
        targetSettledOrGone: targetState.targetSettledOrGone,
        alreadyReported,
      })
    ) {
      return;
    }
    const where = watch.environmentId === undefined ? "" : ` environmentId ${watch.environmentId}`;
    const snapshot = yield* readTargetSnapshot(watch, settledRunId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const title = snapshot?.title ?? watch.title?.trim() ?? linkTitle(watch.link);
    const target =
      watch.link ?? (title ? `[${title}](thread://${watch.threadId})` : watch.threadId);
    const verb = outcomeVerb(status);
    const summary = title
      ? `${title} ${verb}`
      : `${watch.kind === "send" ? "Thread" : "Launched thread"} ${verb}`;
    const detail = formatWatchNotificationDetail({
      target,
      prompt: watch.prompt ?? snapshot?.prompt,
      reply: snapshot?.reply,
    });
    const carriesMessage = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => isJonLabEnabled(settings.jonLabsEnabled, "handoff-text")),
      Effect.orElseSucceed(() => true),
    );
    const read = `threadId ${watch.threadId}${where}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: watch.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: carriesMessage
        ? launchNoticeText({
            target: watch.link ?? watch.threadId,
            status,
            reply: snapshot?.finalMessage,
            read,
          })
        : `The thread you launched, ${watch.link ?? watch.threadId}, ended: ${status}. Read it with t3_thread_read ${read}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary,
        detail,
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
        Effect.flatMap((outcome) =>
          notify(watch, outcome ?? { status: "gone", settledRunId: watch.runId }),
        ),
        Effect.andThen(
          Effect.suspend(() => {
            if (!open.delete(key)) return Effect.void;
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

  const unwatch: LaunchWatches["Service"]["unwatch"] = (callerId, threadId) =>
    Effect.suspend(() => {
      const removed = unwatchPair(open, callerId, threadId);
      return removed > 0 ? save : Effect.void;
    });

  const watch: LaunchWatches["Service"]["watch"] = Effect.fn("LaunchWatches.watch")(
    function* (entry) {
      const externallyWatched = yield* checkExternallyWatched(entry.callerId, entry.threadId);
      if (externallyWatched) {
        yield* unwatch(entry.callerId, entry.threadId);
        return;
      }
      replaceWatchesForPair(open, keyOf(entry), entry);
      yield* save;
      yield* follow(entry);
    },
  );

  const watchSend: LaunchWatches["Service"]["watchSend"] = Effect.fn("LaunchWatches.watchSend")(
    function* (scope, environmentId, sent, notifyOnCompletion, prompt) {
      const callerId = scope.thread?.threadId;
      if (callerId === undefined) return;
      let hasReverseWatch = false;
      for (const other of open.values()) {
        if (other.callerId === sent.threadId && other.threadId === callerId) {
          hasReverseWatch = true;
          break;
        }
      }
      const externallyWatched = yield* checkExternallyWatched(callerId, sent.threadId);
      const earlyDecision = decideWatchSend({
        callerId,
        threadId: sent.threadId,
        taskId: sent.taskId,
        delivery: sent.delivery,
        notifyOnCompletion,
        targetCreatedBy: "agent",
        hasReverseWatch,
        externallyWatched,
      });
      if (earlyDecision === "unwatch") {
        yield* unwatch(callerId, sent.threadId);
        return;
      }
      if (earlyDecision === "skip") return;
      const target =
        environmentId === undefined
          ? yield* threads.getThreadRecords(sent.threadId, []).pipe(Effect.map((r) => r.thread))
          : (yield* forwarding.readThread(scope, environmentId, {
              threadId: sent.threadId,
              limit: 1,
            })).thread;
      const finalDecision = decideWatchSend({
        callerId,
        threadId: sent.threadId,
        taskId: sent.taskId,
        delivery: sent.delivery,
        notifyOnCompletion,
        targetCreatedBy: target.createdBy,
        hasReverseWatch,
        externallyWatched,
      });
      if (finalDecision !== "watch") return;
      const boundedPrompt = trimBounded(prompt, MAX_WATCH_PROMPT_CHARS);
      const title = target.title.trim() || undefined;
      yield* watch({
        callerId,
        threadId: sent.threadId,
        runId: sent.runId,
        kind: "send",
        ...("projectId" in target ? { projectId: target.projectId } : {}),
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(sent.link === undefined ? {} : { link: sent.link }),
        ...(title === undefined ? {} : { title }),
        ...(boundedPrompt === undefined ? {} : { prompt: boundedPrompt }),
      });
    },
    // The message was sent; a failed watch must not turn that into an error.
    Effect.catchCause((cause) => Effect.logError("launch-watches.watch-send-failed", cause)),
  );

  const start: LaunchWatches["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        const { watchers, alertOff } = yield* readExternalWatchers();
        let pruned = false;
        const latestByPair = new Map<string, string>();
        for (const [key, entry] of open) {
          if (isExternallyWatched(watchers, entry.callerId, entry.threadId, { alertOff })) {
            open.delete(key);
            pruned = true;
            continue;
          }
          const pair = `${entry.callerId}:${entry.threadId}`;
          const prevKey = latestByPair.get(pair);
          if (prevKey !== undefined) {
            open.delete(prevKey);
            pruned = true;
          }
          latestByPair.set(pair, key);
        }
        if (pruned) yield* save;
        yield* Effect.forEach([...open.values()], follow, { discard: true });
      }),
    );

  return LaunchWatches.of({ watch, unwatch, watchSend, start });
});

export const layer = Layer.effect(LaunchWatches, make);
