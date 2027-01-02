// oxlint-disable effecttsgo/node-builtin-import -- persists thread sandbox map in T3 stateDir.
/**
 * T3, its history and logins stay here; a thread's agent runs in its box at the same folder paths. A box
 * is deleted only after a save that succeeded, and a box failure is an error in the thread.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadBoxes } from "@t3tools/contracts";
import type { AgentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GitHubGateway from "../github/GitHubGateway.ts";
import {
  boxBridgeDuration,
  boxOperationDuration,
  boxOperationsTotal,
  boxRsyncFilesTotal,
  increment,
  metricAttributes,
  withMetrics,
} from "../observability/Metrics.ts";
import { type BoxRun, makeBoxBudget, type StartReason } from "./BoxBudget.ts";
import {
  BoxConnection,
  type BoxLowSpace,
  keepOldWork,
  loopbackPortsIn,
  sentEnvironment,
} from "./BoxConnection.ts";
import { HUB_KEY_FILE, openCodeKeyFiles } from "./BoxGateway.ts";
import { antigravityOutputFiles, type BoxShell, openBoxShell } from "./BoxShell.ts";
import { projectsIn } from "./BoxProjects.ts";
import { BoxCheckoutSync, type KeptJobs } from "./BoxSync.ts";
import { runningLongerThan } from "./boxCommands.ts";
import {
  InstaBoxApiError,
  type InstaBoxClient,
  type InstaBoxMachine,
  type InstaBoxSshToken,
  INSTABOX_DEFAULT_SNAPSHOT_NAME,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";
import { readOwnBoxes, withOwnBoxes } from "./OwnBoxes.ts";

export type ThreadExecutionHost = "instabox" | "local";

export interface InstaBoxThreadRecord {
  readonly threadId: string;
  readonly executionHost: ThreadExecutionHost;
  readonly machineId?: string | undefined;
  readonly machineName?: string | undefined;
  /** The image the box was made from. A box from before images has none: its work is kept, then it goes. */
  readonly image?: string | undefined;
  /** Folders the box has worked in. */
  readonly folders?: ReadonlyArray<string> | undefined;
  /** Checkouts its agent made beside them, and the box that last had them all. */
  readonly made?: { readonly machineId: string; readonly roots: ReadonlyArray<string> } | undefined;
  /** Nothing has run in the box since its last successful save. */
  readonly saved?: boolean | undefined;
  /**
   * The thread was given the box for a turn that has not ended, also when the server stopped in it.
   */
  readonly midTurn?: boolean | undefined;
  /** Since when it stands in the line for a box, and when it left without one: stopped, or cut off. */
  readonly inLine?: { readonly since: number; readonly left?: number | undefined } | undefined;
  /** The thread is archived or deleted; its box goes once its work is saved. */
  readonly retired?: "archived" | "deleted" | undefined;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

interface PersistedInstaBoxState {
  readonly version: 1;
  readonly threads: Record<string, InstaBoxThreadRecord>;
  readonly pool?: ReadonlyArray<PoolBox> | undefined;
  readonly runs?: ReadonlyArray<BoxRun> | undefined;
  /** Folders threads used last, newest first; boxes made ahead already have them. */
  readonly recentFolders?: ReadonlyArray<string> | undefined;
}

/** A box set up ahead that no thread has used. One that has served a thread never comes back here. */
interface PoolBox {
  readonly machineId: string;
  readonly machineName: string;
  readonly image: string;
  readonly ready: boolean;
  /** The one project it holds, which alone may use it; null when it is blank, for any thread. One
   * without this is from before, may hold several projects, and goes to nobody. */
  readonly project?: string | null;
}

/** One being made. It is blank until its project is brought over. */
interface MakingBox {
  readonly project: string | null;
  blank: boolean;
  /** Its room is taken, so it is sure to come. Before that it may still wait for room itself. */
  sure: boolean;
}

/** A thread without a box. All of them stand in one line, in the order of `inOrder`. */
interface Waiter {
  readonly threadId: string;
  readonly project: string | undefined;
  /** A person writes in it. */
  person: boolean;
  /** The thread that started it has a box, and keeps it while it waits for this one. */
  helper: boolean;
  /** When it first joined. One whose box came to nothing stands where it stood. */
  readonly since: number;
  /** A box is being made for it alone. */
  making: boolean;
  /** Null when its box still has to be connected. */
  readonly given: Deferred.Deferred<ThreadBox | null, InstaBoxApiError | BoxError>;
}
const fits = (box: { readonly project?: string | null }, project: string | undefined) =>
  box.project === null || (project !== undefined && box.project === project);

export class BoxError extends Schema.TaggedError<BoxError>()("BoxError", {
  step: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `This thread's box failed while ${this.step}: ${this.detail}`;
  }
}

const STATE_FILE_NAME = "instabox-threads.json";
const UNIT_PREFIX = "instabox:";
const SAVE_INTERVAL = "30 seconds";
const TICK = "15 seconds";
/** What a stopping server gives the copies still running. Its service ends it after 25 seconds. */
const LAST_SAVE = "20 seconds";
/**
 * Waiting boxes with one of the projects used last in each; the others are blank. Blank ones serve
 * several chats started together, whether in one project or in several.
 */
const PROJECTS_AHEAD = 1;
/** T3 keeps an idle agent for two minutes first, so a box pauses about three minutes after a turn. */
const LINGER_SECONDS = 60;
/** The service's own limit is a week. */
const TOKEN_KEPT_MS = 24 * 60 * 60_000;
/** How long an awake pool box waits for the new thread someone began to type. */
const AWAKE_MS = 4 * 60_000;
const POOL_SIZE = 3;
/** Agents start threads in groups. Those started together have their boxes by then. */
const NEXT_AFTER = "5 seconds";
/** Each box holds 20 GB of the plan's disk, so an idle thread's box is saved and deleted. */
const KEEP_IDLE_BOX_MS = 3 * 24 * 3_600_000;
/** How long a box is kept for an agent that starts, or that was cut off and continues by itself. */
const COMES_BACK_MS = 5 * 60_000;
/** How long an idle box that could not be saved is left alone before it is tried again. */
const STUCK_AGAIN_MS = 10 * 60_000;
/** Longer than this and saving an idle box goes on beside the line that needs its room. */
const MAKES_ROOM_MS = 90_000;
const START_WAITS = 180;
/** How many boxes that never run a thread is made before it is told. */
const BOXES_TRIED = 3;
/** InstaBox may not find a box that runs, so one counts as gone only after this many looks. */
const GONE_LOOKS = 5;
/** How often a folder on its way into a box is looked after, and how long a lost box's copy may end. */
const LOOK_MS = 30_000;
const LET_GO_MS = 10_000;
/** Boxes that stop answering while a thread starts, before it is told. */
const STARTS_TRIED = 3;
const FIRST_RUN_LOOK_MS = 200;
const TERMINAL_VM_STATES = new Set(["failed", "error", "deleted", "dead", "terminated"]);
/** True when a VM state can never transition to `running`, so polling should stop immediately. */
export const isTerminalVmState = (state: string): boolean => TERMINAL_VM_STATES.has(state);
const DISK_RUN = "disk past the plan";
/** State kept beside the boxes' machine directories, never pruned as a vanished machine. */
const NON_MACHINE_BOX_DIRS = new Set(["gateway", "threads", "shells"]);
/** A person writes in a thread when they last did so within this. */
const WRITES_IN_MS = 24 * 3_600_000;
/** An agent that stays on this server and ran no command for this long does not need its box awake. */
const SHELL_IDLE_MS = 2 * 60_000;
const WARM_SCRIPT = `export PATH="/srv/t3/.local/bin:$PATH"
for program in claude codex opencode node git rsync; do "$program" --version; done
node -e 1; find /srv/t3 -maxdepth 6 -not -path "*/node_modules/*" -not -path "*/.blood/*" >/dev/null 2>&1 || true`;

const hashOf = (threadId: string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 12);

export function isInstaBoxUnit(unit: string): boolean {
  return unit.startsWith(UNIT_PREFIX);
}

/** When a person last wrote in a thread, in epoch milliseconds, and the thread it is a helper of. */
type AboutThread = (
  threadId: string,
) => Effect.Effect<{ readonly writtenAt: number | null; readonly startedBy: string | null }>;

export interface InstaBoxThreadManagerShape {
  readonly enabled: boolean;
  /** Threads run in boxes unless one says otherwise, so no process may serve two of them. */
  readonly defaultEnabled: boolean;
  readonly setExecutionHost: (threadId: string, host: ThreadExecutionHost) => Effect.Effect<void>;
  readonly shouldUseInstaBox: (
    threadId: string,
    env?: NodeJS.ProcessEnv | undefined,
  ) => Effect.Effect<boolean>;
  /** Where every thread runs, now and after each change. */
  readonly names: Stream.Stream<ThreadBoxes>;
  /**
   * The step a thread waits at before its box is ready, as a startup phase
   * (`box-queue:2/5`, `box-make`, `box-wake`, `box-sync`, `box-shell`), or undefined.
   */
  readonly waitPhase: (threadId: string) => Stream.Stream<string | undefined>;
  /** What the thread's agent cannot start without yet, in words, or undefined. */
  readonly waitsFor: (threadId: string) => Effect.Effect<string | undefined>;
  readonly getThreadRecord: (threadId: string) => Effect.Effect<InstaBoxThreadRecord | undefined>;
  readonly wrapCommand: (input: {
    readonly threadId: string;
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string | undefined;
    readonly env: NodeJS.ProcessEnv;
    /** A port the agent listens on that this server connects to. */
    readonly listenPort?: number | undefined;
    /** The agent's own id of the chat it continues, when it says so at its start. */
    readonly continues?: string | undefined;
  }) => Effect.Effect<AgentScopeCommand, InstaBoxApiError | BoxError>;
  readonly releaseUnit: (unit: string) => Effect.Effect<void>;
  /**
   * Why the thread's agent ended when that was not its own doing: its box can no longer be reached,
   * or killed it for want of memory. `detail` is the agent's own account of its end.
   */
  readonly lostAgent: (threadId: string, detail: string) => Effect.Effect<string | undefined>;
  /** Kills everything the thread runs in its box. Succeeds with whether there was anything. */
  readonly killThread: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Makes this server's copy of a folder current with every box working in its checkout, or with one
   * thread's. After the save that `ended` a run, and until the thread is `working` again, only
   * changes made on this server are looked for.
   */
  readonly saveFolder: (
    cwd: string,
    options?: { readonly threadId?: string | undefined; readonly ended?: boolean },
  ) => Effect.Effect<void, BoxError>;
  /** Its turn is over and nothing continues it by itself, so another thread may have its box. */
  readonly turnEnded: (threadId: string) => Effect.Effect<void>;
  /** The thread's agent starts on a message, so its box may change again. */
  readonly working: (threadId: string) => Effect.Effect<void>;
  /** Someone is looking at the thread until the scope closes, so a message may follow. */
  readonly viewing: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
  /** The thread's next command runs at once, with no box to wake or make. */
  readonly isAwake: (threadId: string) => Effect.Effect<boolean>;
  /** Someone is typing a message for this folder. */
  readonly typing: (cwd: string) => Effect.Effect<void>;
  /** Something in a box opened a project of its thread's folder that is only on this server so far. */
  readonly openProject: (machineId: string, root: string) => Effect.Effect<void, BoxError>;
  /** A run of this thread is being prepared, by an agent or by someone who typed. */
  readonly preparing: (threadId: string, folder: string, byAgent: boolean) => Effect.Effect<void>;
  /** Sets how to look up what a thread's place in the line depends on. */
  readonly onAboutThread: (lookUp: AboutThread) => void;
  /** The threads whose box is nearly full, each once, for its agent to be told. */
  readonly lowOnSpace: Effect.Effect<ReadonlyArray<BoxLowSpace & { readonly threadId: string }>>;
  /** Recheck a delayed warning immediately before it is delivered. */
  readonly confirmLowSpace: (
    threadId: string,
    low: BoxLowSpace,
  ) => Effect.Effect<BoxLowSpace | null>;
  /**
   * The commands of the thread's box that outlived the agent that ran them, for the one that starts
   * now. Those that have ended are not told again.
   */
  readonly takeKeptJobs: (threadId: string) => Effect.Effect<ReadonlyArray<KeptJobs>>;
  /** Such commands that have all ended, until the chat is told. */
  readonly endedJobs: Effect.Effect<ReadonlyArray<KeptJobs & { readonly threadId: string }>>;
  readonly toldJobs: (threadId: string, unit: string) => Effect.Effect<void>;
  /** Ends once a thread waits because every box there is room for is in use. */
  readonly wanted: Effect.Effect<void>;
  /** Saves and deletes an archived or deleted thread's box. */
  readonly retire: (threadId: string, reason: "archived" | "deleted") => Effect.Effect<void>;
  /** Resolves a running box's machineId to its owning threadId. */
  readonly threadForMachine?: (machineId: string) => string | undefined;
  /** Closes orphaned `to: null` runs and prunes undisposed `boxes/<machineId>` state dirs. */
  readonly reconcile?: () => Effect.Effect<void>;
}

const disabledManager: InstaBoxThreadManagerShape = {
  enabled: false,
  defaultEnabled: false,
  setExecutionHost: () => Effect.void,
  shouldUseInstaBox: () => Effect.succeed(false),
  names: Stream.make({ names: {}, others: null }),
  waitPhase: () => Stream.make(undefined),
  waitsFor: () => Effect.undefined,
  getThreadRecord: () => Effect.undefined,
  wrapCommand: ({ command, args }) => Effect.succeed({ command, args }),
  releaseUnit: () => Effect.void,
  lostAgent: () => Effect.undefined,
  killThread: () => Effect.succeed(false),
  saveFolder: () => Effect.void,
  turnEnded: () => Effect.void,
  working: () => Effect.void,
  viewing: () => Effect.void,
  isAwake: () => Effect.succeed(true),
  typing: () => Effect.void,
  preparing: () => Effect.void,
  openProject: () => Effect.void,
  onAboutThread: () => {},
  lowOnSpace: Effect.succeed([]),
  confirmLowSpace: (_threadId, low) => Effect.succeed(low),
  takeKeptJobs: () => Effect.succeed([]),
  endedJobs: Effect.succeed([]),
  toldJobs: () => Effect.void,
  wanted: Effect.never,
  retire: () => Effect.void,
};

export const InstaBoxThreadManager = Context.Reference<InstaBoxThreadManagerShape>(
  "@t3tools/server/InstaBoxThreadManager",
  { defaultValue: () => disabledManager },
);

/** Max concurrent VM create / connect operations so boxes boot in parallel without thrashing. */
export const VM_BOOT_CONCURRENCY = 4;

/** The part of a box connection the manager uses. */
export type ThreadBox = Pick<
  BoxConnection,
  | "alive"
  | "changed"
  | "probe"
  | "sshSaid"
  | "timings"
  | "units"
  | "kept"
  | "folders"
  | "chats"
  | "claim"
  | "save"
  | "homeReady"
  | "openProject"
  | "takeLowSpace"
  | "confirmLowSpace"
  | "saveAll"
  | "forward"
  | "launch"
  | "close"
> & {
  readonly syncCheckout?: BoxConnection["syncCheckout"];
  readonly bringFiles?: BoxConnection["bringFiles"];
  readonly sync: Pick<BoxCheckoutSync, "reap" | "jobs" | "left" | "made" | "sync"> & {
    readonly rsyncFiles?: { toBox: number; toServer: number };
    readonly bridgeMs?: { local: number; ssh: number };
  };
};

export interface MakeInstaBoxThreadManagerOptions {
  readonly stateDir: string;
  readonly client: InstaBoxClient;
  readonly defaultEnabled: boolean;
  readonly poolSize: number;
  readonly lingerSeconds: number;
  /** Dollars a month boxes may cost past the plan's included credit. */
  readonly extraUsd: number;
  readonly extraUntil?: number | undefined;
  readonly hostEnv?: NodeJS.ProcessEnv | undefined;
  /** The server is stopping, so agents are only let go: their commands go on in their boxes. */
  readonly stopping?: (() => boolean) | undefined;
  readonly connect: (input: {
    readonly machineId: string;
    readonly image: string;
    /** Nothing has run in the box since its work was last saved. */
    readonly saved: boolean;
  }) => Effect.Effect<ThreadBox, InstaBoxApiError | BoxError>;
}

/** The one error a thread shows. A refusal, such as used-up credit, already says what to do. */
const asBoxError = (error: InstaBoxApiError | BoxError) =>
  error._tag === "BoxError"
    ? error
    : new BoxError({
        step: "starting",
        detail: error.status === 402 ? error.detail : error.message,
      });

const attempt = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new BoxError({ step, detail: cause instanceof Error ? cause.message : String(cause) }),
  });

/** A copy between a box and this server. Once begun it ends, also when the server stops meanwhile. */
const copying = <A>(step: string, run: () => Promise<A>) =>
  Effect.uninterruptible(attempt(step, run));

/** Images are named for when their filling began, as `<name>-20261227025848` in UTC. */
export function imageTime(image: string): number {
  const digits = /-(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(image)?.slice(1).map(Number);
  // An unknown time means every program is compared, which is slow but never leaves one out.
  if (digits === undefined) return 0;
  return Date.UTC(digits[0]!, digits[1]! - 1, digits[2], digits[3], digits[4], digits[5]);
}

/** Losing this file would lose track of boxes that hold work, so an unreadable one stops the start. */
function readState(statePath: string): PersistedInstaBoxState {
  if (!NodeFS.existsSync(statePath)) return { version: 1, threads: {} };
  return JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as PersistedInstaBoxState;
}

export const makeInstaBoxThreadManager = Effect.fn("InstaBoxThreadManager.make")(function* (
  options: MakeInstaBoxThreadManagerOptions,
) {
  const {
    stateDir,
    client,
    defaultEnabled,
    poolSize,
    lingerSeconds,
    extraUsd,
    extraUntil,
    hostEnv,
    stopping = () => false,
    connect,
  } = options;
  const layerScope = yield* Effect.scope;
  const nowMs = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
  const nowIso = () => DateTime.formatIso(DateTime.nowUnsafe());
  const statePath = NodePath.join(stateDir, STATE_FILE_NAME);
  const threadDirOf = (threadId: string) =>
    NodePath.join(stateDir, "boxes", "threads", hashOf(threadId));

  const persisted = readState(statePath);
  const records = new Map(Object.entries(persisted.threads));
  const locks = new Map<string, Semaphore.Semaphore>();
  const bootLock = Semaphore.makeUnsafe(VM_BOOT_CONCURRENCY);
  const connectBox = (target: Parameters<typeof connect>[0]) =>
    bootLock.withPermits(1)(connect(target));
  const boxes = new Map<string, ThreadBox>();
  const unitThreads = new Map<string, string>();
  /** Agents that run on this server and only their commands in the box. */
  const shells = new Map<string, BoxShell>();
  /** When each connected box last had a reason to be awake. */
  const wantedAt = new Map<string, number>();
  /** Threads whose last run's work is saved and that have not been given anything to do since. */
  const settled = new Set<string>();
  /** Threads whose latest agent was started in its box, and whether that connection has dropped. */
  const agents = new Map<string, { dropped: boolean }>();
  const viewers = new Map<string, number>();
  let pool = persisted.pool ?? [];
  let awake: { readonly entry: PoolBox; readonly box: ThreadBox; at: number } | null = null;
  const runs = [...(persisted.runs ?? [])];
  let recentFolders = persisted.recentFolders ?? [];

  const isWorking = (threadId: string, box: ThreadBox) =>
    box.units.size > 0 ||
    (nowMs() - (wantedAt.get(threadId) ?? 0) < SHELL_IDLE_MS &&
      [...shells.keys()].some((unit) => unitThreads.get(unit) === threadId));

  const startedAt = nowMs();
  /** When each thread was given its box, or its agent last let go of it. */
  const heldAt = new Map<string, number>();
  /** Nothing of it runs now, but its agent is about to start, or continues after it was cut off. */
  const comesBack = (threadId: string) =>
    records.get(threadId)?.midTurn === true &&
    nowMs() - Math.max(heldAt.get(threadId) ?? 0, startedAt) < COMES_BACK_MS;
  // Records that do not say it yet: those in use when that server stopped.
  for (const [threadId, record] of records) {
    if (record.midTurn !== undefined) continue;
    const recent = startedAt - Date.parse(record.lastUsedAt) < COMES_BACK_MS;
    records.set(threadId, { ...record, midTurn: record.saved === false || recent });
  }
  // Those that stood in the line when that server stopped.
  for (const [threadId, record] of records) {
    const { inLine } = record;
    if (inLine === undefined || inLine.left !== undefined) continue;
    records.set(threadId, { ...record, inLine: { ...inLine, left: startedAt } });
  }

  /**
   * Every thread that waits for a box: those a person writes in, then the helpers of threads that have
   * one, which come free no sooner than their helpers are done, then the others, each first come first.
   * Whatever comes free goes to the first it fits.
   */
  const line: Array<Waiter> = [];
  const inOrder = (
    a: Pick<Waiter, "person" | "helper" | "since">,
    b: Pick<Waiter, "person" | "helper" | "since">,
  ) =>
    Number(b.person) - Number(a.person) || Number(b.helper) - Number(a.helper) || a.since - b.since;
  /** Its place, kept until its agent starts or cannot, and for a while after it was stopped. */
  const placeOf = (threadId: string) => {
    const inLine = records.get(threadId)?.inLine;
    if (inLine === undefined) return undefined;
    return nowMs() - (inLine.left ?? nowMs()) < COMES_BACK_MS ? inLine.since : undefined;
  };
  const leavePlace = (threadId: string) => {
    if (records.get(threadId)?.inLine !== undefined) update(threadId, { inLine: undefined });
  };
  const keepPlace = (threadId: string) => {
    const inLine = records.get(threadId)?.inLine;
    if (inLine !== undefined) update(threadId, { inLine: { ...inLine, left: nowMs() } });
  };
  /** Threads whose idle box could not go when its room was needed, so it is still there. */
  const stuck = new Map<string, { readonly at: number; readonly why: string }>();
  /** Drains per-box rsync file counts and local/ssh bridge spans into OTLP metrics. */
  const flushRsyncCounts = Effect.fn("InstaBoxThreadManager.flushRsyncCounts")(function* (
    box: ThreadBox,
  ) {
    const counts = box.sync.rsyncFiles;
    if (counts !== undefined) {
      const toBox = counts.toBox;
      const toServer = counts.toServer;
      counts.toBox = 0;
      counts.toServer = 0;
      if (toBox > 0) yield* increment(boxRsyncFilesTotal, { direction: "toBox" }, toBox);
      if (toServer > 0) yield* increment(boxRsyncFilesTotal, { direction: "toServer" }, toServer);
    }
    const bridge = box.sync.bridgeMs;
    if (bridge !== undefined) {
      const local = bridge.local;
      const ssh = bridge.ssh;
      bridge.local = 0;
      bridge.ssh = 0;
      if (local > 0) {
        yield* Metric.update(
          Metric.withAttributes(boxBridgeDuration, metricAttributes({ hop: "local" })),
          Duration.millis(local),
        );
      }
      if (ssh > 0) {
        yield* Metric.update(
          Metric.withAttributes(boxBridgeDuration, metricAttributes({ hop: "ssh" })),
          Duration.millis(ssh),
        );
      }
    }
  });
  /** The idle boxes that could not make room, as last logged. */
  let toldKept = "";
  /** What the start of each thread's agent is at, and since when. */
  const starting = new Map<string, { readonly step: string; readonly since: number }>();
  const waitsFor = (threadId: string) => {
    const minutes = (since: number) => `${Math.floor((nowMs() - since) / 60_000)} min so far`;
    const at = line.findIndex((waiter) => waiter.threadId === threadId);
    const waiter = line[at];
    if (waiter?.making) return `its new box to start, ${minutes(waiter.since)}`;
    if (waiter !== undefined) {
      const kept = [...stuck].map(
        ([other, { why }]) => `. The idle box of ${other} could not make room: ${why}`,
      );
      return `a free box, number ${at + 1} of ${line.length} in the line, ${minutes(waiter.since)}${kept.join("")}`;
    }
    const start = starting.get(threadId);
    return start && `${start.step}, ${minutes(start.since)}`;
  };
  let aboutThread: AboutThread = () => Effect.succeed({ writtenAt: null, startedBy: null });
  const rankOf = (threadId: string) =>
    Effect.map(aboutThread(threadId), ({ writtenAt, startedBy }) => ({
      person: writtenAt !== null && nowMs() - writtenAt < WRITES_IN_MS,
      helper: startedBy !== null && records.get(startedBy)?.machineId !== undefined,
    }));
  /** Rung when somebody joins the line, a box that was being made is done, or an agent let its box go. */
  const bell = yield* Queue.sliding<void>(1);
  /** Open while somebody waits because every box there is room for is in use. */
  const noRoom = Latch.makeUnsafe(false);

  /** What the thread's agent is waiting for before it can start, in words the client can show. */
  const waitPhaseOf = (threadId: string): string | undefined => {
    const at = line.findIndex((waiter) => waiter.threadId === threadId);
    if (at !== -1) {
      const waiter = line[at]!;
      return waiter.making ? "box-make" : `box-queue:${at + 1}/${line.length}`;
    }
    const step = starting.get(threadId)?.step;
    if (step === undefined) return undefined;
    switch (step) {
      case "its folder to be copied into its box":
        return "box-sync";
      case "setting up its shell":
        return "box-shell";
      case "its box to wake":
      case "its box to answer again":
        return "box-wake";
      case "its box's last save to end":
        return "box";
      default:
        return "box";
    }
  };

  /** The wait step each thread is at now, as last told to clients. */
  const waitSteps = new Map<string, string>();
  /** Clients that follow one thread's wait step, each with its own queue in order. */
  const waitWatchers = new Map<string, Set<Queue.Queue<string | undefined, Cause.Done>>>();
  const waitTold = new Map<string, string | undefined>();
  const refreshWaits = () => {
    const threads = new Set([
      ...waitSteps.keys(),
      ...line.map(({ threadId }) => threadId),
      ...starting.keys(),
    ]);
    for (const threadId of threads) {
      const phase = waitPhaseOf(threadId);
      if (phase === undefined) waitSteps.delete(threadId);
      else waitSteps.set(threadId, phase);
    }
  };
  const tellWaits = () => {
    for (const [threadId, watchers] of waitWatchers) {
      const phase = waitSteps.get(threadId);
      if (waitTold.has(threadId) && waitTold.get(threadId) === phase) continue;
      waitTold.set(threadId, phase);
      for (const queue of watchers) Queue.offerUnsafe(queue, phase);
    }
  };
  const setStarting = (threadId: string, step: string, since: number, tell = true) => {
    starting.set(threadId, { step, since });
    if (tell) tellBoxes();
  };

  const nameWatchers = new Set<() => void>();
  const boxNames = (): ThreadBoxes => {
    const names: Record<string, string | null> = {};
    for (const [threadId, { executionHost, machineName }] of records) {
      if (executionHost === "local") names[threadId] = null;
      else if (machineName !== undefined) {
        names[threadId] = `instabox-${machineName.replace(/^t3-/, "").slice(0, 8)}`;
      } else if (!defaultEnabled) names[threadId] = "instabox";
    }
    for (const { threadId } of line) names[threadId] = "waiting for a box";
    const waits = Object.fromEntries(waitSteps);
    return {
      names,
      others: defaultEnabled ? "instabox" : null,
      ...(Object.keys(waits).length === 0 ? {} : { waits }),
    };
  };

  const tellNames = () => {
    for (const changed of nameWatchers) changed();
  };
  const tellBoxes = () => {
    refreshWaits();
    tellNames();
    tellWaits();
  };
  const leaveLine = (waiter: Waiter) => {
    const at = line.indexOf(waiter);
    if (at === -1) return false;
    line.splice(at, 1);
    tellBoxes();
    return true;
  };

  const persist = () => {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const payload: PersistedInstaBoxState = {
      version: 1,
      threads: Object.fromEntries(records),
      pool,
      runs,
      recentFolders,
    };
    const next = `${statePath}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
    NodeFS.writeFileSync(next, JSON.stringify(payload, null, 2), { mode: 0o600 });
    NodeFS.renameSync(next, statePath);
    tellNames();
  };
  const budget = makeBoxBudget({ client, extraUsd, extraUntil, runs, persist });
  const update = (threadId: string, change: Partial<InstaBoxThreadRecord>) => {
    const timestamp = nowIso();
    const existing = records.get(threadId) ?? {
      threadId,
      executionHost: "instabox" as const,
      createdAt: timestamp,
    };
    records.set(threadId, { ...existing, ...change, lastUsedAt: timestamp });
    persist();
  };

  const lockOf = (threadId: string) => {
    let lock = locks.get(threadId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(threadId, lock);
    }
    return lock;
  };
  const locked = <A, E>(threadId: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => lockOf(threadId).withPermits(1)(effect));

  const report = (threadId: string, notes: ReadonlyArray<string>) =>
    Effect.forEach(notes, (note) => Effect.logWarning("Box save", { threadId, note }), {
      discard: true,
    });

  const suspend = Effect.fn("InstaBoxThreadManager.suspend")(function* (machineId: string) {
    yield* client.suspendMachine(machineId);
    yield* budget.stopped(machineId);
  });

  /** Ends once a box that is being made or woken runs. The account may not even find a new one at first. */
  const firstRun = Effect.fn("InstaBoxThreadManager.firstRun")(function* (machineId: string) {
    for (let waited = 0; waited < START_WAITS * 1000; waited += FIRST_RUN_LOOK_MS) {
      const state = (yield* client.getMachine(machineId))?.state;
      if (state === "running") return;
      if (state !== undefined && isTerminalVmState(state)) {
        return yield* new BoxError({
          step: "starting",
          detail: `its box entered terminal state '${state}'`,
        });
      }
      yield* Effect.sleep(FIRST_RUN_LOOK_MS);
    }
    return yield* new BoxError({ step: "starting", detail: "it did not start in three minutes" });
  });
  /** The account's box, or null when it is really gone. */
  const lookUp = Effect.fn("InstaBoxThreadManager.lookUp")(function* (machineId: string) {
    for (let looks = 1; ; looks += 1) {
      const machine = yield* client.getMachine(machineId);
      if (machine !== null || looks === GONE_LOOKS) {
        if (looks > 1) {
          yield* Effect.logWarning("InstaBox did not find a box at first", {
            machineId,
            looks,
            state: machine?.state ?? "gone",
          });
        }
        return machine;
      }
      yield* Effect.sleep("500 millis");
    }
  });
  /**
   * Of what the account does with a box, only its failure. That it succeeded shows in the box itself,
   * and the report of it can come much later or never.
   */
  const onlyFailure = <E>(reported: Effect.Effect<unknown, E>) =>
    Effect.interruptible(Effect.andThen(reported, Effect.never));

  /** Starts a box and connects to it. The gateway holds a connection until its box is awake. */
  const start = Effect.fn("InstaBoxThreadManager.start")(function* (
    target: Parameters<typeof connect>[0],
    reason: StartReason,
    known: InstaBoxMachine | null = null,
  ) {
    const { machineId } = target;
    for (let waited = 0; waited < START_WAITS; waited += 1) {
      const machine = (waited === 0 ? known : null) ?? (yield* lookUp(machineId));
      if (machine === null) {
        return yield* new BoxError({ step: "starting", detail: "InstaBox no longer has it" });
      }
      if (isTerminalVmState(machine.state)) {
        return yield* new BoxError({
          step: "starting",
          detail: `its box entered terminal state '${machine.state}'`,
        });
      }
      if (machine.state === "running") {
        yield* budget.started(machineId);
        return yield* connectBox(target);
      }
      if (machine.state === "suspended" || machine.state === "stopped") {
        yield* budget.allowStart(reason, machineId);
        yield* budget.started(machineId);
        let opened: ThreadBox | null = null;
        const again = Effect.andThen(Effect.interruptible(firstRun(machineId)), connectBox(target));
        return yield* Effect.raceFirst(
          onlyFailure(client.resumeMachine(machineId)),
          connectBox(target).pipe(
            Effect.catch(() => again),
            Effect.tap((box) => Effect.sync(() => void (opened = box))),
            Effect.uninterruptible,
          ),
        ).pipe(Effect.tapCause(() => Effect.sync(() => opened?.close())));
      }
      // Still being made or paused by an earlier request.
      yield* Effect.sleep("1 second");
    }
    return yield* new BoxError({ step: "starting", detail: "it did not start in three minutes" });
  });

  /** Takes a box that is gone off its thread's record, so that nothing shows it as the thread's. */
  const forgetGone = Effect.fn("InstaBoxThreadManager.forgetGone")(function* (
    threadId: string,
    machineId: string,
  ) {
    yield* Effect.logWarning("A thread's box is gone, so it gets another", { threadId, machineId });
    // Should InstaBox have it after all, it would go on costing. One with unsaved work stays.
    if (records.get(threadId)?.saved === true) {
      yield* client.deleteMachine(machineId).pipe(Effect.ignore, Effect.forkIn(layerScope));
    }
    yield* budget.stopped(machineId);
    update(threadId, { machineId: undefined, machineName: undefined, image: undefined });
  });

  /** A box a chat was given and no agent began in. The first version's records do not say so. */
  const unused = ({ saved, folders }: InstaBoxThreadRecord) =>
    saved === true && folders?.length === 0;
  /**
   * Deletes a box no agent worked in, else the one used longest ago that is not working, saving it first
   * when it holds anything new. Its thread gets another when it returns. False when none could go.
   */
  const evictOne = Effect.fn("InstaBoxThreadManager.evictOne")(function* () {
    const oldestFirst = [...records.values()]
      // Nor one that is awake for someone who has its thread open: they are about to write there.
      .filter(
        ({ threadId, machineId }) => machineId && !(viewers.has(threadId) && boxes.has(threadId)),
      )
      .toSorted(
        (a, b) =>
          Number(b.retired !== undefined) - Number(a.retired !== undefined) ||
          Number(viewers.has(a.threadId)) - Number(viewers.has(b.threadId)) ||
          Number(unused(b)) - Number(unused(a)) ||
          a.lastUsedAt.localeCompare(b.lastUsedAt),
      );
    const kept: Record<string, string> = {};
    for (const { threadId, machineId } of oldestFirst) {
      const box = boxes.get(threadId);
      if (box !== undefined && isWorking(threadId, box)) continue;
      const failed = stuck.get(threadId);
      let why = comesBack(threadId)
        ? "its turn has not ended"
        : failed !== undefined && nowMs() - failed.at < STUCK_AGAIN_MS
          ? failed.why
          : null;
      if (why === null) {
        const found = yield* lookUp(machineId!).pipe(Effect.result);
        if (Result.isFailure(found)) why = `InstaBox was asked for it: ${found.failure.message}`;
        else if (found.success === null) {
          why = "InstaBox does not find it";
          // Deleting it would free nothing, and its chat gets another either way.
          const forgotten = yield* lockOf(threadId).withPermitsIfAvailable(1)(
            Effect.suspend(() => {
              const record = records.get(threadId);
              if (record?.machineId !== machineId || record?.saved === false) {
                return Effect.succeed(false);
              }
              boxes.get(threadId)?.close();
              boxes.delete(threadId);
              return Effect.as(forgetGone(threadId, machineId!), true);
            }),
          );
          if (Option.getOrElse(forgotten, () => false)) continue;
        }
        if (why !== null) stuck.set(threadId, { at: nowMs(), why });
      }
      if (why !== null) {
        kept[threadId] = why;
        continue;
      }
      // A thread that is being given its box holds its lock and may itself wait for this room.
      const going = yield* lockOf(threadId)
        .withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            if (records.get(threadId)?.retired !== undefined) {
              yield* retireNow(threadId);
              return records.get(threadId)?.machineId === undefined;
            }
            const current = boxes.get(threadId);
            if (comesBack(threadId)) return false;
            if (current !== undefined) {
              // It may have started again while this waited.
              if (isWorking(threadId, current)) return false;
              yield* pause(threadId, current);
            } else if (records.get(threadId)?.saved === false && records.get(threadId)?.image) {
              // Commands may go on in it that nobody has looked for since this server started.
              if (isWorking(threadId, yield* ready(threadId))) {
                kept[threadId] = "commands still run in it";
                return false;
              }
            }
            if (records.get(threadId)?.machineId !== machineId) return false;
            yield* discard(threadId);
            return true;
          }),
        )
        .pipe(
          Effect.map(
            Option.getOrElse(() => {
              kept[threadId] = "it is being started or saved";
              return false;
            }),
          ),
          Effect.catch((error) => {
            stuck.set(threadId, { at: nowMs(), why: error.message });
            return Effect.logWarning("A box is kept although its room is needed", {
              threadId,
              machineId,
              detail: error.message,
            }).pipe(Effect.as(false));
          }),
          Effect.ensuring(Queue.offer(bell, undefined)),
          // A server that stops waits a while for each connected box, not for a save without end.
          Effect.forkDetach,
        );
      const gone = yield* Fiber.join(going).pipe(Effect.timeoutOption(MAKES_ROOM_MS));
      if (Option.isNone(gone)) {
        const why = `saving it takes longer than ${MAKES_ROOM_MS / 1000} seconds and goes on`;
        stuck.set(threadId, { at: nowMs(), why });
        kept[threadId] = why;
      } else if (gone.value) return true;
      else kept[threadId] ??= stuck.get(threadId)?.why ?? "it was needed again";
    }
    // Asked every two seconds while somebody waits, so only what is new is told.
    const now = Object.entries(kept).flat().join("\n");
    if (now !== toldKept) {
      toldKept = now;
      yield* Effect.logWarning("No idle box could make room", { kept });
    }
    return false;
  });

  /** Boxes in the pool that are being set up or woken, so not to be touched. */
  const inHand = new Set<string>();
  const setPool = (next: ReadonlyArray<PoolBox>) => {
    pool = next;
    persist();
  };
  /**
   * Deletes a waiting box and says whether it did. No thread ever used it, so there is nothing in it
   * to save. Whoever chose it may have waited since, and a thread may have taken it meanwhile.
   */
  const dropWaiting = Effect.fn("InstaBoxThreadManager.dropWaiting")(function* (entry: PoolBox) {
    if (
      !pool.some(({ machineId }) => machineId === entry.machineId) ||
      inHand.has(entry.machineId) ||
      awake?.entry.machineId === entry.machineId
    )
      return false;
    setPool(pool.filter(({ machineId }) => machineId !== entry.machineId));
    if ((yield* client.getMachine(entry.machineId)) !== null) {
      yield* client.deleteMachine(entry.machineId);
    }
    yield* budget.stopped(entry.machineId);
    return true;
  });

  /** How many boxes too many there are for one more, after making room where it can. */
  const findRoom = Effect.fn("InstaBoxThreadManager.findRoom")(function* () {
    let over = yield* budget.boxesOver;
    // Waiting boxes, which here fit nobody in the line, go before any that a thread used.
    for (const entry of pool.filter(({ ready }) => ready)) {
      if (over <= 0) break;
      if (yield* dropWaiting(entry)) over -= 1;
    }
    // The account's own figure may lag behind a deletion, which must not cost another box.
    while (over > 0) {
      if (!(yield* evictOne())) break;
      over -= 1;
    }
    return over;
  });

  /**
   * Held from looking for room until the account counts the new box, so that boxes made side by side
   * cannot share the last of the disk the plan includes. Nobody waits for room while holding it.
   */
  const roomLock = Semaphore.makeUnsafe(1);
  /** Makes a box and waits until it runs. `onAccepted` runs as soon as the account counts it. */
  const create = Effect.fn("InstaBoxThreadManager.create")(
    function* (onAccepted: (box: PoolBox) => void) {
      yield* bootLock.withPermits(1)(
        Effect.gen(function* () {
          const from = performance.now();
          const image = yield* client.resolveBaseImage();
          const machineName = `t3-${NodeCrypto.randomUUID().slice(0, 13)}`;
          const accepted = yield* Deferred.make<string>();
          const context = yield* Effect.context<never>();
          const reported = client.createMachine({
            name: machineName,
            baseImage: image,
            metadata: { managedBy: "t3code" },
            onAccepted: (machineId) => {
              onAccepted({ machineId, machineName, image: image.snapshotName, ready: false });
              Effect.runSyncWith(context)(Deferred.succeed(accepted, machineId));
            },
          });
          const machineId = yield* Effect.raceFirst(
            onlyFailure(reported),
            Effect.tap(Deferred.await(accepted), firstRun),
          );
          yield* budget.started(machineId);
          yield* Effect.logInfo("A box was created", {
            machineId,
            machineName,
            image: image.snapshotName,
            durationMs: Math.round(performance.now() - from),
          });
        }),
      );
    },
    withMetrics({
      counter: boxOperationsTotal,
      timer: boxOperationDuration,
      attributes: { operation: "create" },
    }),
  );
  /** Holds the room until `make` calls `counted` or ends; `make` itself goes on after that. */
  const withRoom = Effect.fn("InstaBoxThreadManager.withRoom")(function* <E>(
    make: (counted: () => void) => Effect.Effect<void, E>,
  ) {
    const counted = yield* Deferred.make<void>();
    const context = yield* Effect.context<never>();
    const done = Deferred.succeed(counted, undefined);
    const fiber = yield* make(() => void Effect.runSyncWith(context)(done)).pipe(
      Effect.ensuring(done),
      Effect.forkIn(layerScope),
    );
    yield* Deferred.await(counted);
    return fiber;
  });

  const poolLock = Semaphore.makeUnsafe(1);
  const awakeLock = Semaphore.makeUnsafe(1);

  const notFull = (error: Error) =>
    Effect.logWarning("The pool of ready boxes is not full", { detail: error.message });
  /** Boxes being made for the pool that no thread has got yet. */
  const making: Array<MakingBox> = [];
  /** The project a folder is of. Every worktree of a repository is of one project. */
  const projectOf = (folder: string) => Effect.promise(() => BoxCheckoutSync.projectOf(folder));
  const mayGet = (one: MakingBox, project: string | undefined) => one.blank || fits(one, project);

  /** Who in the line no box that is sure to come is for, first come first. */
  const unserved = () => {
    const coming = making.filter(({ sure }) => sure);
    return line.filter((waiter) => {
      if (waiter.making) return false;
      const at = coming.findIndex((one) => mayGet(one, waiter.project));
      if (at !== -1) coming.splice(at, 1);
      return at === -1;
    });
  };

  /** Makes one box, connects it and sets it up, then pauses it, or hands it to a waiting thread. */
  const makeAhead = Effect.fn("InstaBoxThreadManager.makeAhead")(function* (one: MakingBox) {
    let made: PoolBox | undefined;
    let given = false;
    const done = () => {
      const at = making.indexOf(one);
      if (at !== -1) making.splice(at, 1);
    };
    const give = (box: ThreadBox) =>
      Effect.suspend(() => {
        const waiter = line.find((other) => !other.making && mayGet(one, other.project));
        if (waiter === undefined || made === undefined) return Effect.succeed(false);
        given = true;
        done();
        leaveLine(waiter);
        assign(waiter.threadId, made);
        return Deferred.succeed(waiter.given, box);
      });
    yield* Effect.gen(function* () {
      yield* budget.allowStart("extra");
      const making = yield* roomLock.withPermits(1)(
        Effect.gen(function* () {
          // A spare never costs a thread its box, nor takes the room somebody waits for.
          if (unserved().length > 0 || (yield* budget.boxesOver) > 0) {
            return yield* new BoxError({
              step: "starting",
              detail: "no disk is free for a box ahead",
            });
          }
          return yield* withRoom((counted) =>
            create((entry) => {
              made = { ...entry, project: one.project };
              one.sure = true;
              inHand.add(entry.machineId);
              setPool([...pool, made]);
              counted();
            }),
          );
        }),
      );
      yield* Fiber.join(making);
      if (made === undefined) return;
      const { machineId, image } = made;
      const box = yield* connectBox({ machineId, image, saved: false });
      yield* Effect.gen(function* () {
        if (yield* give(box)) return;
        const { project } = one;
        if (project !== null) {
          one.blank = false;
          yield* attempt("bringing a project over", () => box.save(project)).pipe(
            // One bad folder must not cost every later box its project.
            Effect.tapError(() =>
              Effect.sync(() => {
                recentFolders = recentFolders.filter((folder) => folder !== project);
              }),
            ),
          );
          if (yield* give(box)) return;
        }
        yield* attempt("bringing settings over", () => box.homeReady);
        yield* client.exec(machineId, { cmd: WARM_SCRIPT, timeoutSeconds: 120 });
        if (yield* give(box)) return;
      }).pipe(Effect.ensuring(Effect.sync(() => (given ? undefined : box.close()))));
      if (given) return;
      yield* suspend(machineId);
      setPool(
        pool.map((entry) => (entry.machineId === machineId ? { ...entry, ready: true } : entry)),
      );
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          if (!given) done();
          if (made !== undefined) inHand.delete(made.machineId);
          // It is ready or it failed; whoever counted on it looks again.
          return Queue.offer(bell, undefined);
        }),
      ),
    );
  });

  /**
   * Tops the pool up on the newest image. Only with `tidy` does a box of a project not used lately make
   * way: right after a chat took a box, another chat may be about to ask for that one.
   */
  const fillPool = (tidy: boolean) =>
    poolLock
      .withPermits(1)(
        Effect.gen(function* () {
          if (poolSize === 0) return;
          const image = yield* client.resolveBaseImage();
          for (const entry of pool) {
            if (inHand.has(entry.machineId)) continue;
            if (entry.ready && entry.image === image.snapshotName && entry.project !== undefined)
              continue;
            yield* dropWaiting(entry);
          }
          // Side by side, and without holding up the next look: chats may take several in a row.
          const present = recentFolders.filter((folder) => NodeFS.existsSync(folder));
          const recent = new Set(yield* Effect.forEach(present, projectOf));
          const wanted: Array<string | null> = [...recent].slice(
            0,
            Math.min(PROJECTS_AHEAD, poolSize - 1),
          );
          // Blank ones first, since any chat can use them.
          while (wanted.length < poolSize) wanted.unshift(null);
          const have = [
            ...pool.filter((entry) => entry.ready && !inHand.has(entry.machineId)),
            ...making,
          ];
          const extra = have.filter((one) => {
            const at = one.project === undefined ? -1 : wanted.indexOf(one.project);
            if (at === -1) return true;
            wanted.splice(at, 1);
            return false;
          });
          const calm = tidy && making.length === 0;
          const missing = calm
            ? wanted
            : wanted.slice(0, Math.max(0, wanted.length - extra.length));
          for (const project of missing) {
            // One of a project not used lately makes way. No thread ever used it.
            const old = calm ? extra.pop() : undefined;
            if (old !== undefined) {
              if (!("machineId" in old) || !(yield* dropWaiting(old))) continue;
            }
            const one: MakingBox = { project, blank: true, sure: false };
            making.push(one);
            yield* makeAhead(one).pipe(Effect.catch(notFull), Effect.forkIn(layerScope));
          }
        }),
      )
      .pipe(Effect.catch(notFull));

  /** The waiting box to give a thread of this project: its own before a blank one. */
  const waitingFor = (project: string | undefined) => {
    const able = pool.filter((entry) => entry.ready && fits(entry, project));
    return able.find((entry) => entry.project !== null) ?? able[0];
  };
  const putAwakeToSleep = Effect.gen(function* () {
    if (awake === null) return;
    const { entry, box } = awake;
    awake = null;
    box.close();
    yield* suspend(entry.machineId);
  });

  /** Wakes a pool box for a thread that is about to be sent; with `bring`, puts the folder in it. */
  const wake = (cwd: string, bring: boolean) =>
    awakeLock
      .withPermits(1)(
        Effect.gen(function* () {
          const project = yield* projectOf(cwd);
          if (awake !== null && !awake.box.alive) awake = null;
          if (awake !== null && !fits(awake.entry, project)) yield* putAwakeToSleep;
          if (awake === null) {
            const entry = waitingFor(project);
            if (entry === undefined) return;
            // Nothing has ever run in it.
            inHand.add(entry.machineId);
            const box = yield* start({ ...entry, saved: true }, "extra").pipe(
              Effect.ensuring(Effect.sync(() => inHand.delete(entry.machineId))),
            );
            awake = { entry, box, at: nowMs() };
          }
          awake.at = nowMs();
          const { box } = awake;
          if (bring && !box.folders.has(cwd)) {
            // From here on it is this project's, even if only half of it arrives.
            const woken = { ...awake.entry, project };
            awake = { ...awake, entry: woken };
            setPool(pool.map((entry) => (entry.machineId === woken.machineId ? woken : entry)));
            yield* attempt("bringing its folder over", () => box.save(cwd)).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  // Half a folder must not reach a thread, so the pool replaces this one.
                  awake = null;
                  box.close();
                  setPool(
                    pool.map((entry) =>
                      entry.machineId === woken.machineId ? { ...entry, ready: false } : entry,
                    ),
                  );
                }),
              ),
            );
          }
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not wake a box ahead of a new thread", {
            detail: error.message,
          }),
        ),
      );

  const sleepAwake = awakeLock.withPermits(1)(putAwakeToSleep);

  const assign = (threadId: string, entry: PoolBox) => {
    heldAt.set(threadId, nowMs());
    pool = pool.filter(({ machineId }) => machineId !== entry.machineId);
    update(threadId, {
      machineId: entry.machineId,
      machineName: entry.machineName,
      image: entry.image,
      folders: [],
      saved: true,
      midTurn: true,
    });
  };

  /** Gives a thread a box that is ready, if there is one that fits it and nobody ahead of it. */
  const claim = (
    threadId: string,
    project: string | undefined,
    ahead: ReadonlyArray<Waiter>,
    still = () => true,
  ) =>
    // One being woken is closer to ready than any other, so this waits for it.
    awakeLock.withPermits(1)(
      Effect.sync(() => {
        const live = awake?.box.alive && fits(awake.entry, project) ? awake : null;
        const entry = live?.entry ?? waitingFor(project);
        if (entry === undefined || ahead.some((other) => fits(entry, other.project))) return null;
        if (!still()) return null;
        if (live !== null) awake = null;
        assign(threadId, entry);
        return { box: live?.box ?? null };
      }),
    );

  /**
   * Makes a box for the first in the line. False when there is no room for one now. A thread that a
   * person writes in may take one place past the plan's disk, out of the extra money approved.
   */
  const serveFirst = Effect.gen(function* () {
    if (unserved().length === 0) return true;
    yield* budget.allowStart("needed");
    const over = yield* findRoom();
    const mayPass = over === 1 && (yield* budget.extraLeft);
    // The first may have been stopped, or got another box, while room was made.
    const waiter = unserved()[0];
    if (waiter === undefined) return true;
    if (over > 0 && !(mayPass && waiter.person)) return false;
    waiter.making = true;
    tellBoxes();
    yield* withRoom((counted) =>
      create((entry) => {
        if (leaveLine(waiter)) assign(waiter.threadId, entry);
        // It was stopped in this moment. The pool deletes what is not ready.
        else setPool([...pool, { ...entry, project: null }]);
        counted();
      }).pipe(
        Effect.matchCauseEffect({
          onSuccess: () => Deferred.succeed(waiter.given, null),
          onFailure: (cause) => {
            leaveLine(waiter);
            return Deferred.failCause(waiter.given, cause);
          },
        }),
        Effect.asVoid,
      ),
    );
    return true;
  }).pipe(
    // What stops one being made is told to the thread it would have been for.
    Effect.catch((error) =>
      Effect.suspend(() => {
        const waiter = unserved()[0];
        if (waiter === undefined) return Effect.succeed(true);
        leaveLine(waiter);
        return Deferred.fail(waiter.given, error);
      }),
    ),
  );

  yield* Effect.gen(function* () {
    yield* Queue.take(bell);
    while (line.length > 0) {
      // Someone may have written in one since it began to wait.
      for (const waiter of line.filter(({ person }) => !person)) {
        Object.assign(waiter, yield* rankOf(waiter.threadId));
      }
      line.sort(inOrder);
      tellBoxes();
      for (const waiter of line.filter((one) => !one.making)) {
        const claimed = yield* claim(waiter.threadId, waiter.project, [], () => leaveLine(waiter));
        if (claimed !== null) yield* Deferred.succeed(waiter.given, claimed.box);
      }
      if (unserved().length === 0) break;
      if (yield* roomLock.withPermits(1)(serveFirst)) continue;
      yield* noRoom.open;
      yield* Queue.take(bell).pipe(Effect.timeoutOption("2 seconds"));
    }
    yield* noRoom.close;
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("Serving the line for boxes failed", { cause })),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  /** A connection that ended by itself. Whoever still ran in that box lost it with that. */
  const droppedConnection = Effect.fn("InstaBoxThreadManager.droppedConnection")(function* (
    threadId: string,
    box: ThreadBox,
  ) {
    const agent = agents.get(threadId);
    if (agent === undefined || agent.dropped) return;
    agent.dropped = true;
    const machineId = records.get(threadId)?.machineId;
    const machine =
      machineId === undefined
        ? null
        : yield* client.getMachine(machineId).pipe(Effect.orElseSucceed(() => undefined));
    yield* Effect.logWarning("The connection to a thread's box was lost", {
      threadId,
      machineId,
      box: machine === undefined ? "unknown" : (machine?.state ?? "gone"),
      ssh: box.sshSaid,
    });
  });

  /** The box behind a connection that may have dropped, or null when that box is gone. */
  const reached = Effect.fn("InstaBoxThreadManager.reached")(function* (
    threadId: string,
    box: ThreadBox,
  ) {
    if (box.alive) return box;
    const machineId = records.get(threadId)?.machineId;
    if (machineId === undefined || (yield* lookUp(machineId)) === null) return null;
    return yield* ready(threadId);
  });

  /** The thread's running, connected box; claimed, made, resumed or reconnected as needed. */
  const ready: (
    threadId: string,
    reason?: StartReason,
    folder?: string,
  ) => Effect.Effect<ThreadBox, InstaBoxApiError | BoxError> = Effect.fn(
    "InstaBoxThreadManager.ready",
  )(function* (threadId: string, reason: StartReason = "needed", folder?: string) {
    const open = boxes.get(threadId);
    if (open?.alive) return open;
    if (open !== undefined) yield* droppedConnection(threadId, open);
    open?.close();
    boxes.delete(threadId);

    const existing = records.get(threadId);
    let machineId = existing?.machineId;
    if (machineId !== undefined && existing?.image === undefined) {
      yield* discard(threadId);
      machineId = undefined;
    }
    let machine = machineId === undefined ? null : yield* lookUp(machineId);
    if (machineId !== undefined && machine === null) {
      if (existing?.saved === false) {
        yield* Effect.logError("A box disappeared before its last work was saved", {
          threadId,
          machineId,
        });
      }
      yield* forgetGone(threadId, machineId);
    }
    let box: ThreadBox | null = null;
    let tried = 0;
    const at = folder ?? existing?.folders?.[0];
    const project = at === undefined ? undefined : yield* projectOf(at);
    while (box === null && machine === null) {
      const rank = yield* rankOf(threadId);
      // One that lost its box while the server stopped does not start again at the end.
      const since = placeOf(threadId) ?? (comesBack(threadId) ? startedAt : nowMs());
      const ahead = line.filter(
        (other) => !other.making && inOrder(other, { ...rank, since }) <= 0,
      );
      const claimed = yield* claim(threadId, project, ahead);
      if (claimed !== null) box = claimed.box;
      else {
        const waiter: Waiter = {
          threadId,
          project,
          ...rank,
          since,
          making: false,
          given: yield* Deferred.make<ThreadBox | null, InstaBoxApiError | BoxError>(),
        };
        update(threadId, { inLine: { since } });
        line.push(waiter);
        line.sort(inOrder);
        tellBoxes();
        yield* Queue.offer(bell, undefined);
        // The wait can be long, so stopping the thread ends it.
        const given = Effect.interruptible(Deferred.await(waiter.given)).pipe(
          // Only a box that was being made for it, not what forbids making one.
          Effect.catchIf(
            () => waiter.making && (tried += 1) < BOXES_TRIED,
            (error) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("A new box came to nothing; its thread gets another", {
                  threadId,
                  machineId: records.get(threadId)?.machineId,
                  detail: error.message,
                });
                // Nothing ever ran in it.
                update(threadId, { saved: true });
                yield* discard(threadId);
                return null;
              }),
          ),
          Effect.ensuring(Effect.sync(() => leaveLine(waiter))),
        );
        box = yield* given.pipe(Effect.onInterrupt(() => Effect.sync(() => keepPlace(threadId))));
      }
      yield* fillPool(false).pipe(Effect.forkIn(layerScope));
      // One that no longer exists held nothing, so the next one serves.
      const next = records.get(threadId)?.machineId;
      if (box === null && next !== undefined) {
        machine = yield* lookUp(next);
        if (machine === null) yield* forgetGone(threadId, next);
      }
    }
    // A box the thread already had still has to wake and connect.
    tellBoxes();
    const record = records.get(threadId)!;
    if (box === null) {
      const target = {
        machineId: record.machineId!,
        image: record.image!,
        saved: record.saved === true,
      };
      box = yield* start(target, reason, machine);
      for (const folder of record.folders ?? []) box.folders.add(folder);
    }
    box.claim({ threadId, threadDir: threadDirOf(threadId) });
    boxes.set(threadId, box);
    leavePlace(threadId);
    wantedAt.set(threadId, nowMs());
    for (const unit of box.kept.keys()) {
      yield* awaitJobs(threadId, box, unit).pipe(Effect.forkIn(layerScope));
    }
    return box;
  });

  const letGo = (threadId: string, box: ThreadBox, unit: string) => {
    box.kept.delete(unit);
    box.units.delete(unit);
    wantedAt.set(threadId, nowMs());
  };
  /** Waits for the commands an earlier agent left running, which keep the box until the chat is told. */
  const awaitJobs = (threadId: string, box: ThreadBox, unit: string) =>
    attempt("waiting for what runs in it", () => box.sync.jobs(unit)).pipe(
      Effect.map(({ kept }) => {
        if (kept === null) letGo(threadId, box, unit);
        else box.kept.set(unit, kept);
      }),
      Effect.catch((error) =>
        Effect.suspend(() => {
          // The next connection finds them again; without this, nothing would make one.
          letGo(threadId, box, unit);
          return Effect.logWarning("Lost sight of the commands that go on in a box", {
            threadId,
            detail: error.message,
          });
        }),
      ),
    );
  const toldJobs: InstaBoxThreadManagerShape["toldJobs"] = (threadId, unit) =>
    Effect.suspend(() => {
      const box = boxes.get(threadId);
      if (box?.kept.has(unit) !== true) return Effect.void;
      return attempt("putting away what ran in it", () => box.sync.reap(unit)).pipe(
        // The next connection finds them again then; the chat knows a message it has had by its name.
        Effect.catch((error) =>
          Effect.logWarning("Could not put away the commands a chat was told of", {
            threadId,
            detail: error.message,
          }),
        ),
        Effect.andThen(Effect.sync(() => letGo(threadId, box, unit))),
      );
    });
  /** Kept agents whose chat knows that their commands still run. */
  const noted = new Set<string>();
  const takeKeptJobs: InstaBoxThreadManagerShape["takeKeptJobs"] = Effect.fn(
    "InstaBoxThreadManager.takeKeptJobs",
  )(function* (threadId) {
    const record = records.get(threadId);
    if (record?.machineId === undefined || record.image === undefined || record.saved !== false) {
      return [];
    }
    const box = yield* locked(threadId, ready(threadId)).pipe(Effect.orElseSucceed(() => null));
    if (box === null) return [];
    const kept = [...box.kept.values()].filter(({ unit, running }) => !running || !noted.has(unit));
    for (const { unit } of kept) noted.add(unit);
    yield* Effect.forEach(
      kept.filter(({ running }) => !running),
      ({ unit }) => toldJobs(threadId, unit),
      { discard: true },
    );
    return kept;
  });

  const saveAll = Effect.fn("InstaBoxThreadManager.saveAll")(
    function* (threadId: string, box: ThreadBox) {
      const from = performance.now();
      yield* report(threadId, yield* copying("saving its work", () => box.saveAll()));
      yield* flushRsyncCounts(box);
      const { machineId, made } = records.get(threadId) ?? {};
      const more = [...box.sync.made].filter((root) => !made?.roots.includes(root));
      // Until an older box's checkouts are in this one, the record must go on saying so.
      if (more.length > 0 && machineId !== undefined) {
        const roots = [...(made?.roots ?? []), ...more];
        update(threadId, { made: { machineId: made?.machineId ?? machineId, roots } });
      }
      if (box.units.size === 0) update(threadId, { saved: true });
      const durationMs = Math.round(performance.now() - from);
      if (durationMs >= 1_000) {
        yield* Effect.logInfo("Box save completed", {
          threadId,
          machineId,
          durationMs,
          ...box.timings,
        });
      }
    },
    withMetrics({
      counter: boxOperationsTotal,
      timer: boxOperationDuration,
      attributes: { operation: "save" },
    }),
  );

  /** Makes a folder the same on both sides, with the checkouts the agent made in an earlier box. */
  const bring = Effect.fn("InstaBoxThreadManager.bring")(
    function* (threadId: string, box: ThreadBox, folder: string, restoreOpenCode = false) {
      yield* report(
        threadId,
        yield* copying("bringing its folder over", () =>
          restoreOpenCode ? box.save(folder, false, { restoreOpenCode: true }) : box.save(folder),
        ),
      );
      yield* flushRsyncCounts(box);
      const { machineId, made } = records.get(threadId) ?? {};
      if (machineId === undefined || made === undefined || made.machineId === machineId) return;
      const seen = new Set<string>();
      const roots: Array<string> = [];
      for (const root of made.roots) {
        const resolved = NodePath.resolve(root);
        if (seen.has(resolved) || !NodeFS.existsSync(NodePath.join(root, ".git"))) continue;
        seen.add(resolved);
        roots.push(root);
      }
      const normalizedFolder = NodePath.resolve(folder);
      for (const root of roots) {
        if (NodePath.resolve(root) === normalizedFolder) continue;
        yield* copying("bringing a checkout its agent made over", () => box.sync.sync(root));
      }
      yield* flushRsyncCounts(box);
      update(threadId, { made: { machineId, roots } });
    },
    withMetrics({
      counter: boxOperationsTotal,
      timer: boxOperationDuration,
      attributes: { operation: "bring" },
    }),
  );

  /**
   * Brings a folder over, and looks now and then whether the box still answers. A silent one is let go,
   * which ends what copies through it; what does not end even then is not waited for.
   */
  const bringWatched = Effect.fn("InstaBoxThreadManager.bringWatched")(function* (
    threadId: string,
    box: ThreadBox,
    folder: string,
    restoreOpenCode = false,
  ) {
    const copy = yield* bring(threadId, box, folder, restoreOpenCode).pipe(Effect.forkDetach);
    const watch = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(LOOK_MS);
        const reachable =
          (yield* Effect.promise(() => box.probe({ closeOnFailure: false }))) !== null;
        yield* Effect.logWarning("A folder is still being copied into its box", {
          threadId,
          machineId: records.get(threadId)?.machineId,
          reachable,
          running: runningLongerThan(LOOK_MS / 2),
        });
        if (reachable) continue;
        yield* Effect.sleep(LET_GO_MS);
        return yield* new BoxError({
          step: "bringing its folder over",
          detail: "the box stopped answering",
        });
      }
    });
    // Whoever starts the thread still waits for the copy when it is stopped, but not for a lost one.
    yield* Effect.raceFirst(Effect.interruptible(Fiber.join(copy)), Effect.interruptible(watch));
  });

  /** Saves, then pauses. The disk survives a pause, so work that could not be saved waits there. */
  const pause = Effect.fn("InstaBoxThreadManager.pause")(function* (
    threadId: string,
    box: ThreadBox,
  ) {
    // A new connection may have found commands that go on in it.
    if (box.units.size > 0) return;
    yield* saveAll(threadId, box).pipe(
      Effect.catch((error) =>
        Effect.logError("A box was paused with unsaved work; it is kept", {
          threadId,
          detail: error.message,
        }),
      ),
    );
    boxes.delete(threadId);
    wantedAt.delete(threadId);
    box.close();
    const machineId = records.get(threadId)?.machineId;
    if (machineId === undefined) return;
    yield* suspend(machineId).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not pause an idle box; it is still running", {
          threadId,
          machineId,
          detail: error.message,
        }),
      ),
    );
  });

  const wrapCommand: InstaBoxThreadManagerShape["wrapCommand"] = Effect.fn(
    "InstaBoxThreadManager.wrapCommand",
  )(
    function* ({ threadId, name, command, args, cwd, env, listenPort, continues }) {
      if (cwd === undefined) {
        return yield* new BoxError({
          step: "starting",
          detail: `${name} did not say which folder it works in`,
        });
      }
      const since = nowMs();
      setStarting(threadId, "its box's last save to end", since, false);
      return yield* locked(
        threadId,
        Effect.gen(function* () {
          const from = performance.now();
          setStarting(threadId, "its box to wake", since, false);
          if (`${hostEnv?.HOME ?? "/"}/`.startsWith(`${cwd}/`.replace("//", "/"))) {
            return yield* new BoxError({
              step: "opening its folder",
              detail: `${cwd} holds this server's own sign-ins, which never go into a box. Start the thread in a folder inside it`,
            });
          }
          let box = yield* ready(threadId, "needed", cwd);
          const readyMs = Math.round(performance.now() - from);
          const unit = `${UNIT_PREFIX}${hashOf(threadId)}:${NodeCrypto.randomUUID().slice(0, 8)}`;
          return yield* Effect.gen(function* () {
            update(threadId, { retired: undefined });
            for (let tries = 1; ; tries += 1) {
              if (continues !== undefined) box.chats.add(continues);
              setStarting(threadId, "its folder to be copied into its box", since);
              const failed = yield* bringWatched(
                threadId,
                box,
                cwd,
                name.startsWith("opencode"),
              ).pipe(
                Effect.as(null),
                Effect.catch((error) => Effect.succeed(error)),
              );
              if (failed === null) break;
              const current = box;
              const reachable = (yield* Effect.promise(() => current.probe())) !== null;
              if (reachable || tries === STARTS_TRIED) return yield* failed;
              yield* Effect.logWarning("A thread's start lost its box and begins again", {
                threadId,
                detail: failed.message,
                ssh: box.sshSaid,
              });
              setStarting(threadId, "its box to answer again", since);
              box = yield* ready(threadId, "needed", cwd);
            }
            update(threadId, {
              saved: false,
              midTurn: true,
              folders: [...new Set([...(records.get(threadId)?.folders ?? []), cwd])],
            });
            recentFolders = [cwd, ...recentFolders.filter((folder) => folder !== cwd)].slice(0, 10);
            if (listenPort !== undefined) {
              yield* attempt("opening its port", () => box.forward(listenPort));
            }
            yield* Effect.logInfo("A thread's box is ready", {
              threadId,
              name,
              readyMs,
              totalMs: Math.round(performance.now() - from),
              ...box.timings,
            });
            unitThreads.set(unit, threadId);
            settled.delete(threadId);
            stuck.delete(threadId);
            agents.delete(threadId);
            if (NodePath.basename(command) === "agy") {
              let count = 0;
              const geminiIdx = args.indexOf("--gemini-dir");
              const profileDir =
                geminiIdx !== -1 && typeof args[geminiIdx + 1] === "string"
                  ? args[geminiIdx + 1]
                  : undefined;
              let convId = continues;
              const context = yield* Effect.context<never>();
              const run = Effect.runPromiseWith(context);
              setStarting(threadId, "setting up its shell", since);
              const opened = yield* attempt("setting up its shell", () =>
                openBoxShell(
                  NodePath.join(stateDir, "boxes", "shells", hashOf(unit)),
                  async (shell, from, shellArgs) => {
                    count += 1;
                    const output = antigravityOutputFiles(shellArgs, profileDir, convId);
                    convId = output.convId;
                    const started = await run(
                      runInBox(threadId, cwd, `${unit}:${count}`, shell, from, output.files).pipe(
                        Effect.mapError(asBoxError),
                      ),
                    );
                    return {
                      ...started,
                      end: (stopped) => run(started.end(stopped).pipe(Effect.mapError(asBoxError))),
                    };
                  },
                ),
              );
              shells.set(unit, opened);
              const path = `${opened.folder}:${env.PATH ?? ""}`;
              const shell = NodePath.join(opened.folder, "bash");
              return {
                command: "/usr/bin/env",
                args: [`PATH=${path}`, `SHELL=${shell}`, command, ...args],
                unit,
              };
            }
            const sent = sentEnvironment(name);
            const kept = Object.keys(env).filter(
              (key) => key !== "PATH" && env[key] !== hostEnv?.[key] && !sent.includes(key),
            );
            if (kept.length > 0) {
              yield* Effect.logWarning("Variables set for an agent stay out of its box", {
                threadId,
                name,
                kept,
              });
            }
            agents.set(threadId, { dropped: false });
            const launch = box.launch({ unit, name, command, cwd, env });
            return { command: launch.command, args: [...launch.args, ...args], unit };
          }).pipe(
            Effect.tapCause(() => (box.units.size === 0 ? pause(threadId, box) : Effect.void)),
            Effect.ensuring(Effect.sync(() => wantedAt.set(threadId, nowMs()))),
          );
        }).pipe(Effect.tapError(() => Effect.sync(() => leavePlace(threadId)))),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!starting.delete(threadId)) return;
            tellBoxes();
          }),
        ),
      );
    },
    Effect.mapError(asBoxError),
    Effect.uninterruptible,
  );

  const reap = (threadId: string, box: ThreadBox, unit: string) =>
    attempt("stopping its processes", () => box.sync.reap(unit)).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not stop a process in a box", { threadId, detail: error.message }),
      ),
    );

  /** Runs one command of an agent that stays on this server, between two saves. */
  const runInBox = Effect.fn("InstaBoxThreadManager.runInBox")(function* (
    threadId: string,
    folder: string,
    unit: string,
    shell: string,
    cwd: string,
    extraFiles: ReadonlyArray<string> = [],
  ) {
    const box = yield* locked(
      threadId,
      Effect.gen(function* () {
        const opened = yield* ready(threadId, "needed", folder);
        // The agent edits files here itself, so the box needs those first.
        settled.delete(threadId);
        if (opened.syncCheckout !== undefined && opened.folders.has(folder)) {
          yield* report(
            threadId,
            yield* copying("bringing its folder over", () => opened.syncCheckout!(folder, false)),
          );
          yield* flushRsyncCounts(opened);
        } else {
          yield* bring(threadId, opened, folder);
        }
        if (extraFiles.length > 0 && opened.bringFiles !== undefined) {
          yield* copying("bringing provider output files over", () =>
            opened.bringFiles!(extraFiles),
          );
          yield* flushRsyncCounts(opened);
        }
        if (records.get(threadId)?.saved !== false) update(threadId, { saved: false });
        return opened;
      }),
    );
    const { command, args } = box.launch({
      unit,
      name: "shell",
      command: shell,
      cwd,
      env: { PATH: hostEnv?.PATH },
    });
    const end = (stopped: boolean) =>
      locked(
        threadId,
        Effect.gen(function* () {
          const current = boxes.get(threadId) === box && box.alive ? box : yield* ready(threadId);
          if (stopped) yield* attempt("stopping a command", () => current.sync.reap(unit));
          const { left } = yield* attempt("looking at a command", () => current.sync.left(unit));
          // Something it left running can still change files, so the box is not at rest yet.
          if (left === 0) box.units.delete(unit);
          // Always run a synchronous checkout sync after shell commands so immediate provider reads never see stale files.
          if (
            !stopped &&
            left === 0 &&
            current.syncCheckout !== undefined &&
            current.folders.has(folder)
          ) {
            yield* report(
              threadId,
              yield* copying("saving its work", () => current.syncCheckout!(folder, false)),
            );
            yield* flushRsyncCounts(current);
          } else {
            yield* saveAll(threadId, current);
          }
          wantedAt.set(threadId, nowMs());
        }),
      );
    return { command, args, end };
  });

  const releaseUnit: InstaBoxThreadManagerShape["releaseUnit"] = Effect.fn(
    "InstaBoxThreadManager.releaseUnit",
  )(function* (unit) {
    const threadId = unitThreads.get(unit);
    if (threadId === undefined) return;
    yield* locked(
      threadId,
      Effect.gen(function* () {
        if (!unitThreads.delete(unit)) return;
        shells.get(unit)?.close();
        shells.delete(unit);
        const box = boxes.get(threadId);
        // Its commands go on without it, and the next server finds the box as it is.
        if (box === undefined || stopping()) return;
        heldAt.set(threadId, nowMs());
        const mine = Array.from(box.units.keys()).filter((name) => name.startsWith(`${unit}:`));
        for (const name of [unit, ...mine]) {
          // The connection was lost and is there again, and this agent's commands went on.
          if (box.kept.has(name)) continue;
          if (box.alive) yield* reap(threadId, box, name);
          box.units.delete(name);
        }
        if (box.units.size > 0) return;
        // Kept, so that a thread that continues finds it; else the tick below saves and pauses it.
        if (!box.alive) {
          wantedAt.set(threadId, nowMs());
          return yield* droppedConnection(threadId, box);
        }
        yield* saveAll(threadId, box).pipe(
          Effect.catch((error) =>
            Effect.logError("Could not save a box's work; the box keeps it", {
              threadId,
              detail: error.message,
            }),
          ),
        );
        // Stays awake a little for a follow-up; the tick below pauses it.
        wantedAt.set(threadId, nowMs());
      }),
    );
    yield* Queue.offer(bell, undefined);
  }, Effect.uninterruptible);

  const lostAgent: InstaBoxThreadManagerShape["lostAgent"] = Effect.fn(
    "InstaBoxThreadManager.lostAgent",
  )(function* (threadId, detail) {
    if (/\bbox failed while (connecting|starting: it did not start in)\b/.test(detail)) {
      return "This thread's box could not be reached.";
    }
    const agent = agents.get(threadId);
    if (agent === undefined) return undefined;
    // ssh's own code, also for an agent that a signal ended. No agent ends itself with it.
    const cut = /\bcode 255\b/.test(detail);
    const box = boxes.get(threadId);
    if (!agent.dropped && box !== undefined) {
      const kills = yield* Effect.promise(() => box.probe());
      if (kills === null) yield* droppedConnection(threadId, box);
      else if (kills > 0 && cut)
        return "This thread's box ran out of memory and stopped its agent.";
    }
    // The connection may be a new one by now, or the box already put away.
    return agent.dropped || cut ? "The connection to this thread's box was lost." : undefined;
  });

  const saveFolder: InstaBoxThreadManagerShape["saveFolder"] = Effect.fn(
    "InstaBoxThreadManager.saveFolder",
  )(function* (cwd: string, options) {
    const only = options?.threadId;
    const ended = options?.ended === true;
    if (only === undefined ? boxes.size === 0 : !boxes.has(only)) return;
    const root = (yield* attempt("finding its folder", () => BoxCheckoutSync.rootOf(cwd))) ?? cwd;
    for (const [threadId, box] of Array.from(boxes)) {
      if (only !== undefined && threadId !== only) continue;
      for (const folder of Array.from(box.folders)) {
        if (folder !== root && !folder.startsWith(`${root}/`)) continue;
        yield* locked(
          threadId,
          Effect.gen(function* () {
            const held = boxes.get(threadId);
            if (held === undefined) return;
            const rested = !ended && settled.has(threadId);
            const current = yield* reached(threadId, held).pipe(Effect.mapError(asBoxError));
            if (current === null) {
              return yield* new BoxError({ step: "saving its work", detail: "its box is gone" });
            }
            yield* report(
              threadId,
              yield* copying("saving its work", () => current.save(folder, rested)),
            );
          }),
        );
      }
    }
    if (ended && only !== undefined) {
      settled.add(only);
      yield* turnEnded(only);
    }
  });

  const openProject: InstaBoxThreadManagerShape["openProject"] = Effect.fn(
    "InstaBoxThreadManager.openProject",
  )(function* (machineId, root) {
    const record = [...records.values()].find((one) => one.machineId === machineId);
    const box = record && boxes.get(record.threadId);
    if (!box || !record.folders?.some((folder) => projectsIn(folder).includes(root))) {
      return yield* new BoxError({
        step: "opening a project",
        detail: `${root} is not a project of this thread's folder`,
      });
    }
    // With the lock, no save sees half of it.
    yield* locked(
      record.threadId,
      copying("opening a project", () => box.openProject(root)),
    );
  });

  const turnEnded = (threadId: string) =>
    Effect.suspend(() => {
      const record = records.get(threadId);
      if (record === undefined || record.midTurn === false) return Effect.void;
      update(threadId, { midTurn: false });
      return Queue.offer(bell, undefined);
    });

  const working = (threadId: string) =>
    Effect.sync(() => {
      settled.delete(threadId);
      const record = records.get(threadId);
      if (record?.machineId !== undefined && record.midTurn !== true) {
        update(threadId, { midTurn: true });
      }
    });

  /** Deletes a thread's box once its work is saved. The thread gets another if it runs again. */
  const discard: (threadId: string) => Effect.Effect<void, InstaBoxApiError | BoxError> = Effect.fn(
    "InstaBoxThreadManager.discard",
  )(function* (threadId) {
    const record = records.get(threadId);
    if (record?.machineId === undefined) return;
    const { machineId } = record;
    const machine = yield* client.getMachine(machineId);
    if (machine !== null) {
      if (record.image === undefined) {
        if (machine.state !== "running") {
          yield* budget.allowStart("needed", machineId);
          yield* budget.started(machineId);
          yield* Effect.raceFirst(
            onlyFailure(client.resumeMachine(machineId)),
            firstRun(machineId),
          );
        }
        const token = yield* client.createSshToken(machineId);
        const file = NodePath.join(threadDirOf(threadId), "old-box.tar.gz");
        yield* attempt("saving its work", () => keepOldWork(token, file)).pipe(
          Effect.tapError(() => Effect.ignore(suspend(machineId))),
        );
      } else if (record.saved !== true) {
        const box = yield* ready(threadId);
        for (const unit of box.units.keys()) unitThreads.delete(unit);
        yield* attempt("stopping its processes", () => box.sync.reap("*"));
        box.units.clear();
        box.kept.clear();
        yield* saveAll(threadId, box);
      }
      boxes.get(threadId)?.close();
      boxes.delete(threadId);
      wantedAt.delete(threadId);
      yield* client.deleteMachine(machineId);
    }
    yield* budget.stopped(machineId);
    update(threadId, { machineId: undefined, machineName: undefined, image: undefined });
    stuck.delete(threadId);
  });

  const retireNow = Effect.fn("InstaBoxThreadManager.retireNow")(
    function* (threadId: string) {
      const reason = records.get(threadId)?.retired;
      if (reason === undefined) return;
      yield* discard(threadId);
      if (reason === "archived") return;
      records.delete(threadId);
      persist();
      NodeFS.rmSync(threadDirOf(threadId), { recursive: true, force: true });
    },
    withMetrics({
      counter: boxOperationsTotal,
      timer: boxOperationDuration,
      attributes: { operation: "retire" },
    }),
  );
  /** Wakes a thread's own box and brings it up to date before its next message. */
  const rouse = (threadId: string) =>
    Effect.suspend(() => {
      const record = records.get(threadId);
      if (!record?.machineId || !record.image || record.retired) return Effect.void;
      if (record.executionHost !== "instabox") return Effect.void;
      if (boxes.get(threadId)?.alive) {
        wantedAt.set(threadId, nowMs());
        return Effect.void;
      }
      return locked(
        threadId,
        Effect.gen(function* () {
          if (boxes.get(threadId)?.alive) return;
          yield* saveAll(threadId, yield* ready(threadId, "extra"));
        }),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not wake a thread's box ahead of its next message", {
          threadId,
          detail: error.message,
        }),
      ),
    );

  const retire: InstaBoxThreadManagerShape["retire"] = (threadId, reason) =>
    locked(
      threadId,
      Effect.suspend(() => {
        if (!records.has(threadId)) return Effect.void;
        update(threadId, { retired: reason });
        return retireNow(threadId);
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logError("A finished thread's box is kept because its work is not saved", {
          threadId,
          detail: error.message,
        }),
      ),
    );

  /** Whether the box holds something the server lacks, or its record does not say yet that it does not. */
  const unsaved = (threadId: string, box: ThreadBox) =>
    box.changed || (box.units.size === 0 && records.get(threadId)?.saved !== true);

  // Saves what changed while agents run, so a lost box or server costs at most this long.
  yield* Effect.sleep(SAVE_INTERVAL).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(
          [...boxes],
          ([threadId, box]) =>
            locked(
              threadId,
              Effect.suspend(() =>
                boxes.get(threadId) === box && box.alive && unsaved(threadId, box)
                  ? saveAll(threadId, box)
                  : Effect.void,
              ),
            ).pipe(
              Effect.catch((error) =>
                Effect.logError("Could not save a box's work; the box keeps it", {
                  threadId,
                  detail: error.message,
                }),
              ),
            ),
          { discard: true, concurrency: 4 },
        ),
      ),
    ),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  const quietly = (what: string, threadId: string, work: Effect.Effect<void, Error>) =>
    work.pipe(Effect.catch((error) => Effect.logError(what, { threadId, detail: error.message })));

  /** Pauses what nobody needs, and everything when the credit is about to end. */
  const tick = Effect.gen(function* () {
    if (boxes.size === 0 && awake === null) return;
    const creditOut = yield* budget.exhausted.pipe(Effect.orElseSucceed(() => false));
    const now = nowMs();
    if (awake !== null && (creditOut || now - awake.at > AWAKE_MS)) {
      yield* quietly("Could not pause an unused box", "none", sleepAwake);
    }
    for (const [threadId, box] of Array.from(boxes)) {
      const working = isWorking(threadId, box);
      const idle = !working && now - (wantedAt.get(threadId) ?? 0) > lingerSeconds * 1000;
      const exhausted = creditOut && !client.owns?.(records.get(threadId)?.machineId ?? "");
      if (!exhausted && !idle) continue;
      yield* locked(
        threadId,
        Effect.gen(function* () {
          if (boxes.get(threadId) !== box) return;
          if (working) {
            if (!exhausted) return;
            yield* Effect.logError("Stopping a box: this month's credit is used up", { threadId });
            yield* saveAll(threadId, box).pipe(Effect.ignore);
            for (const unit of box.units.keys()) unitThreads.delete(unit);
            yield* reap(threadId, box, "*");
            box.units.clear();
            box.kept.clear();
          }
          // What it held when its connection dropped is still to be saved.
          const current = yield* reached(threadId, box).pipe(
            Effect.catch((error) =>
              Effect.logError("Could not reach a box to save it; it is kept", {
                threadId,
                detail: error.message,
              }).pipe(Effect.as(box)),
            ),
          );
          if (current !== null) return yield* pause(threadId, current);
          boxes.delete(threadId);
          wantedAt.delete(threadId);
        }),
      );
    }
  });
  yield* Effect.sleep(TICK).pipe(Effect.andThen(tick), Effect.forever, Effect.forkIn(layerScope));
  // Again now and then, for a refreshed image or a box that could not be set up.
  yield* fillPool(true).pipe(
    Effect.andThen(Effect.sleep("5 minutes")),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  const ownedMachineIds = (): Set<string> => {
    const owned = new Set<string>();
    for (const record of records.values()) {
      if (record.machineId !== undefined) owned.add(record.machineId);
    }
    for (const entry of pool) owned.add(entry.machineId);
    for (const id of inHand) owned.add(id);
    if (awake !== null) owned.add(awake.entry.machineId);
    return owned;
  };

  /** Closes orphaned `to: null` runs not owned by any thread/pool and prunes dead `boxes/<machineId>` dirs. */
  const reconcile = Effect.fn("InstaBoxThreadManager.reconcile")(function* () {
    const owned = ownedMachineIds();
    const orphanedRuns = [
      ...new Set(
        runs
          .filter(
            (run) => run.to === null && run.machineId !== DISK_RUN && !owned.has(run.machineId),
          )
          .map((run) => run.machineId),
      ),
    ];
    let changed = false;
    yield* Effect.forEach(
      orphanedRuns,
      (machineId) =>
        Effect.gen(function* () {
          if (ownedMachineIds().has(machineId)) return;
          const machine = yield* client
            .getMachine(machineId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (machine === undefined) return;
          if (machine !== null && machine.state === "running") {
            yield* Effect.logWarning("Suspending orphaned running box not owned by any thread", {
              machineId,
            });
            const suspended = yield* client.suspendMachine(machineId).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logError("Could not suspend orphaned running box; keeping run open", {
                  machineId,
                  detail: error.message,
                }).pipe(Effect.as(false)),
              ),
            );
            if (!suspended) return;
          }
          const to = nowMs();
          for (let i = 0; i < runs.length; i += 1) {
            const run = runs[i]!;
            if (run.to === null && run.machineId === machineId) {
              runs[i] = { ...run, to };
              changed = true;
            }
          }
        }),
      { discard: true, concurrency: 2 },
    );
    if (changed) persist();

    const boxesDir = NodePath.join(stateDir, "boxes");
    if (!NodeFS.existsSync(boxesDir)) return;
    const entries = NodeFS.readdirSync(boxesDir, { withFileTypes: true });
    const latestOwned = ownedMachineIds();
    const openRunIds = new Set(runs.filter((run) => run.to === null).map((run) => run.machineId));
    const candidates = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !NON_MACHINE_BOX_DIRS.has(entry.name) &&
          !latestOwned.has(entry.name) &&
          !openRunIds.has(entry.name),
      )
      .map((entry) => entry.name);
    yield* Effect.forEach(
      candidates,
      (machineId) =>
        Effect.gen(function* () {
          if (ownedMachineIds().has(machineId)) return;
          const machine = yield* client
            .getMachine(machineId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (machine === undefined) return;
          if (machine !== null && !isTerminalVmState(machine.state)) return;
          NodeFS.rmSync(NodePath.join(boxesDir, machineId), { recursive: true, force: true });
          yield* Effect.logInfo("Pruned undisposed box state directory", {
            machineId,
            state: machine?.state ?? "gone",
          });
        }),
      { discard: true, concurrency: 2 },
    );
  });

  // A server that stopped mid-run left boxes running; threads that continue reuse theirs first.
  const settle = Effect.suspend(() =>
    Effect.forEach(
      [...records.values()].filter(({ machineId }) => machineId),
      ({ threadId, retired, machineId, image, lastUsedAt }) =>
        quietly(
          "Could not settle a box; it is kept",
          threadId,
          locked(
            threadId,
            Effect.gen(function* () {
              if (retired !== undefined) return yield* retireNow(threadId);
              if (boxes.has(threadId)) return;
              if (nowMs() - Date.parse(lastUsedAt) > KEEP_IDLE_BOX_MS)
                return yield* discard(threadId);
              const machine = yield* client.getMachine(machineId!);
              if (machine?.state !== "running" || image === undefined) return;
              yield* pause(threadId, yield* ready(threadId));
            }),
          ),
        ),
      { discard: true, concurrency: 2 },
    ).pipe(Effect.andThen(reconcile())),
  );
  yield* Effect.sleep("2 minutes").pipe(
    Effect.andThen(settle),
    Effect.andThen(Effect.sleep("1 hour")),
    Effect.forever,
    Effect.forkIn(layerScope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const shell of shells.values()) shell.close();
      awake?.box.close();
      // Closing a connection ends the copy that is on it, so each waits for its thread's lock.
      yield* Effect.forEach(
        boxes,
        ([threadId, box]) =>
          locked(
            threadId,
            Effect.sync(() => box.close()),
          ).pipe(Effect.interruptible, Effect.timeoutOption(LAST_SAVE)),
        { concurrency: "unbounded", discard: true },
      );
      for (const box of boxes.values()) box.close();
    }),
  );

  return {
    enabled: true,
    defaultEnabled,
    setExecutionHost: (threadId, host) =>
      Effect.sync(() => update(threadId, { executionHost: host })),
    shouldUseInstaBox: (threadId, env) =>
      Effect.sync(() => {
        if (env?.T3CODE_INSTABOX === "0" || hostEnv?.T3CODE_INSTABOX === "0") return false;
        const host = records.get(threadId)?.executionHost;
        return host === undefined ? defaultEnabled : host === "instabox";
      }),
    names: Stream.callback<ThreadBoxes>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const send = () => Queue.offerUnsafe(queue, boxNames());
          nameWatchers.add(send);
          send();
          return send;
        }),
        (send) => Effect.sync(() => nameWatchers.delete(send)),
      ),
    ).pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b))),
    waitPhase: (threadId) =>
      Stream.callback<string | undefined>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            let watchers = waitWatchers.get(threadId);
            if (watchers === undefined) {
              watchers = new Set();
              waitWatchers.set(threadId, watchers);
            }
            watchers.add(queue);
            Queue.offerUnsafe(queue, waitPhaseOf(threadId));
            return watchers;
          }),
          (watchers) =>
            Effect.sync(() => {
              watchers.delete(queue);
              if (watchers.size > 0) return;
              waitWatchers.delete(threadId);
              waitTold.delete(threadId);
            }),
        ),
      ).pipe(Stream.changesWith((a, b) => a === b)),
    lowOnSpace: Effect.sync(() =>
      [...boxes].flatMap(([threadId, box]) => {
        const low = box.takeLowSpace();
        return low === null ? [] : [{ threadId, ...low }];
      }),
    ),
    confirmLowSpace: (threadId, low) =>
      Effect.promise(() => {
        if (low.unsaved) return Promise.resolve(low);
        const box = boxes.get(threadId);
        return box === undefined ? Promise.resolve(null) : box.confirmLowSpace(low);
      }),
    takeKeptJobs,
    endedJobs: Effect.sync(() =>
      [...boxes].flatMap(([threadId, box]) => {
        const agents = [...box.units.keys()].some((unit) => !box.kept.has(unit));
        // An agent that is about to continue is told at its start, before it does them again.
        if (comesBack(threadId) && !agents) return [];
        return [...box.kept.values()]
          .filter(({ running }) => !running)
          .map((kept) => ({ threadId, ...kept }));
      }),
    ),
    toldJobs,
    waitsFor: (threadId) => Effect.sync(() => waitsFor(threadId)),
    getThreadRecord: (threadId) => Effect.sync(() => records.get(threadId)),
    wrapCommand,
    releaseUnit,
    lostAgent,
    killThread: (threadId) =>
      Effect.suspend(() => {
        // Its end is asked for, whatever it looks like.
        agents.delete(threadId);
        const box = boxes.get(threadId);
        // No lock: a kill is for a box that is stuck, perhaps in the save that holds it.
        return box === undefined || box.units.size === 0
          ? Effect.succeed(false)
          : attempt("stopping its processes", () => box.sync.reap("*")).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
      }),
    saveFolder,
    turnEnded,
    openProject,
    working,
    isAwake: (threadId) =>
      Effect.sync(() => {
        const box = boxes.get(threadId) ?? (records.get(threadId)?.machineId ? null : awake?.box);
        return box?.alive ?? false;
      }),
    viewing: Effect.fn("InstaBoxThreadManager.viewing")(function* (threadId) {
      yield* Effect.acquireRelease(
        Effect.sync(() => viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1)),
        () =>
          Effect.sync(() => {
            const left = (viewers.get(threadId) ?? 1) - 1;
            if (left > 0) viewers.set(threadId, left);
            else viewers.delete(threadId);
          }),
      );
      yield* rouse(threadId).pipe(Effect.forkIn(layerScope));
    }),
    typing: Effect.fn("InstaBoxThreadManager.typing")(function* (cwd) {
      if (!defaultEnabled) return;
      const viewed = [...viewers.keys()].filter((id) => records.get(id)?.folders?.includes(cwd));
      // A message for the thread on screen, else the first one of a new thread.
      const work =
        viewed.length > 0 ? Effect.forEach(viewed, rouse, { discard: true }) : wake(cwd, true);
      yield* work.pipe(Effect.forkIn(layerScope));
    }),
    preparing: Effect.fn("InstaBoxThreadManager.preparing")(function* (threadId, folder, byAgent) {
      const host = records.get(threadId)?.executionHost;
      if (host === undefined ? !defaultEnabled : host !== "instabox") return;
      // Its worktree is made meanwhile. A failure shows when its agent starts, which tries again.
      yield* locked(threadId, ready(threadId, "needed", folder)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not get a box while a run was prepared", {
            threadId,
            detail: error.message,
          }),
        ),
        Effect.forkIn(layerScope),
      );
      if (!byAgent) return;
      // Nobody types before an agent's threads, so the next one finds a box awake because of this one.
      yield* Effect.sleep(NEXT_AFTER).pipe(
        Effect.andThen(wake(folder, false)),
        Effect.forkIn(layerScope),
      );
    }),
    onAboutThread: (lookUp) => {
      aboutThread = lookUp;
    },
    wanted: noRoom.await,
    retire,
    threadForMachine: (machineId) => {
      for (const record of records.values()) {
        if (record.machineId === machineId) return record.threadId;
      }
      return undefined;
    },
    reconcile: () => reconcile(),
  } satisfies InstaBoxThreadManagerShape;
});

export const layer = Layer.effect(
  InstaBoxThreadManager,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    if (hostEnv.T3CODE_INSTABOX === "0") return disabledManager;
    // A box has this server's folders at the same paths, which only a Linux server can offer.
    if (platform !== "linux") return disabledManager;
    const apiKey = loadInstaBoxApiKey(hostEnv);
    if (apiKey === null) return disabledManager;
    const home = yield* HostProcess.HomeDirectory;
    const { stateDir, attachmentsDir, port } = yield* ServerConfig.ServerConfig;
    const instaBox = makeInstaBoxClient({
      apiKey,
      baseUrl: hostEnv.INSTABOX_API_BASE_URL,
      snapshotName: hostEnv.T3CODE_INSTABOX_SNAPSHOT ?? INSTABOX_DEFAULT_SNAPSHOT_NAME,
    });
    const client = withOwnBoxes(
      instaBox,
      () => readOwnBoxes(NodePath.join(stateDir, "own-boxes.json")),
      () => DateTime.toEpochMillis(DateTime.nowUnsafe()),
    );
    const boxesDir = NodePath.join(stateDir, "boxes");
    const { gateway } = yield* GitHubGateway.GitHubGateway;
    // A box without it could not sign in to anything.
    if (GitHubGateway.isGatewayError(gateway)) return yield* Effect.die(gateway);
    const tokens = new Map<string, { readonly token: InstaBoxSshToken; readonly at: number }>();
    const connect: MakeInstaBoxThreadManagerOptions["connect"] = Effect.fn(
      "InstaBoxThreadManager.connect",
    )(function* ({ machineId, image, saved }) {
      const at = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const kept = tokens.get(machineId);
      const fresh = kept !== undefined && at - kept.at < TOKEN_KEPT_MS;
      const issued = fresh ? kept.token : yield* client.createSshToken(machineId);
      if (!fresh) tokens.set(machineId, { token: issued, at });
      const context = yield* Effect.context<never>();
      const settings = [
        ".claude/settings.json",
        ".codex/config.toml",
        ".config/opencode/opencode.jsonc",
      ].map((file) => NodePath.join(home, file));
      const ports = loopbackPortsIn([...settings, NodePath.join(stateDir, "settings.json")]);
      return yield* attempt("connecting", () =>
        BoxConnection.open(
          {
            address: { machineId, host: issued.host, port: issued.port, token: issued.token },
            home,
            imageTime: imageTime(image),
            stateDir: NodePath.join(boxesDir, machineId),
            attachmentsDir,
            keyFile: NodePath.join(boxesDir, "key"),
            loopbackPorts: [...new Set([port, gateway.port, ...ports])],
            gateway,
            keyFiles: [HUB_KEY_FILE, ...openCodeKeyFiles(home).keys()],
            saved,
          },
          async (script) => {
            const result = await Effect.runPromiseWith(context)(
              client.exec(machineId, { cmd: script, timeoutSeconds: 60 }),
            );
            if (result.exitCode !== 0) {
              throw new Error(`could not prepare the box: ${result.stderr.trim().slice(-600)}`);
            }
          },
        ),
      );
    });
    let stopping = false;
    const onStop = () => {
      stopping = true;
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.on("SIGINT", onStop);
        process.on("SIGTERM", onStop);
      }),
      () =>
        Effect.sync(() => {
          process.off("SIGINT", onStop);
          process.off("SIGTERM", onStop);
        }),
    );
    const manager = yield* makeInstaBoxThreadManager({
      stopping: () => stopping,
      stateDir,
      client: {
        ...client,
        deleteMachine: (machineId) =>
          client
            .deleteMachine(machineId)
            .pipe(Effect.tap(() => Effect.sync(() => gateway.revoke(machineId)))),
      },
      defaultEnabled: true,
      poolSize: POOL_SIZE,
      lingerSeconds: Number(hostEnv.T3CODE_INSTABOX_LINGER_SECONDS ?? LINGER_SECONDS),
      extraUsd: Number(hostEnv.T3CODE_INSTABOX_EXTRA_USD ?? 0),
      // A date that cannot be read allows nothing extra.
      extraUntil: hostEnv.T3CODE_INSTABOX_EXTRA_UNTIL
        ? Date.parse(hostEnv.T3CODE_INSTABOX_EXTRA_UNTIL)
        : undefined,
      hostEnv,
      connect,
    });
    const context = yield* Effect.context<never>();
    gateway.onProject((machineId, root) =>
      Effect.runPromiseWith(context)(manager.openProject(machineId, root)),
    );
    gateway.onThreadForMachine((machineId) => manager.threadForMachine?.(machineId));
    return manager;
  }),
);
