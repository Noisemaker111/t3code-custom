// oxlint-disable effecttsgo/node-builtin-import -- persists thread sandbox map in T3 stateDir.
/**
 * T3, its history and logins stay here; a thread's agent runs in its box at the same folder paths. A box
 * is deleted only after a save that succeeded, and a box failure is an error in the thread.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { AgentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { BoxConnection, loopbackPortsIn } from "./BoxConnection.ts";
import { type BoxGateway, openCodeKeyFiles, startBoxGateway } from "./BoxGateway.ts";
import { BoxCheckoutSync } from "./BoxSync.ts";
import {
  InstaBoxApiError,
  type InstaBoxClient,
  INSTABOX_DEFAULT_SNAPSHOT_NAME,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";

export type ThreadExecutionHost = "instabox" | "local";

export interface InstaBoxThreadRecord {
  readonly threadId: string;
  readonly executionHost: ThreadExecutionHost;
  readonly machineId?: string | undefined;
  readonly machineName?: string | undefined;
  /** The image the box was made from. Boxes from before this runtime have none and are not reused. */
  readonly image?: string | undefined;
  /** Folders the box has worked in. */
  readonly folders?: ReadonlyArray<string> | undefined;
  /** Nothing has run in the box since its last successful save. */
  readonly saved?: boolean | undefined;
  /** The thread is archived or deleted; its box goes once its work is saved. */
  readonly retired?: "archived" | "deleted" | undefined;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

interface PersistedInstaBoxState {
  readonly version: 1;
  readonly threads: Record<string, InstaBoxThreadRecord>;
  readonly spare?: SpareBox | undefined;
}

/** A paused box no thread has used, so a new thread does not wait for one to be made. */
interface SpareBox {
  readonly machineId: string;
  readonly machineName: string;
  readonly image: string;
  readonly ready: boolean;
}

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
const START_WAITS = 180;
const WARM_SCRIPT = `export PATH="/srv/t3/.local/bin:$PATH"
for program in claude codex opencode node git rsync; do "$program" --version; done
node -e 1; find /srv/t3 -maxdepth 6 -not -path "*/node_modules/*" >/dev/null 2>&1 || true`;

const hashOf = (threadId: string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 12);

export function isInstaBoxUnit(unit: string): boolean {
  return unit.startsWith(UNIT_PREFIX);
}

export interface InstaBoxThreadManagerShape {
  readonly enabled: boolean;
  /** Threads run in boxes unless one says otherwise, so no process may serve two of them. */
  readonly defaultEnabled: boolean;
  readonly setExecutionHost: (threadId: string, host: ThreadExecutionHost) => Effect.Effect<void>;
  readonly shouldUseInstaBox: (
    threadId: string,
    env?: NodeJS.ProcessEnv | undefined,
  ) => Effect.Effect<boolean>;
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
  }) => Effect.Effect<AgentScopeCommand, InstaBoxApiError | BoxError>;
  readonly releaseUnit: (unit: string) => Effect.Effect<void>;
  /** Kills everything the thread runs in its box. Succeeds with whether there was anything. */
  readonly killThread: (threadId: string) => Effect.Effect<boolean>;
  /** Makes this server's copy of a folder current with every box working in its checkout. */
  readonly saveFolder: (cwd: string) => Effect.Effect<void, BoxError>;
  /** Saves and deletes an archived or deleted thread's box. */
  readonly retire: (threadId: string, reason: "archived" | "deleted") => Effect.Effect<void>;
}

const disabledManager: InstaBoxThreadManagerShape = {
  enabled: false,
  defaultEnabled: false,
  setExecutionHost: () => Effect.void,
  shouldUseInstaBox: () => Effect.succeed(false),
  getThreadRecord: () => Effect.undefined,
  wrapCommand: ({ command, args }) => Effect.succeed({ command, args }),
  releaseUnit: () => Effect.void,
  killThread: () => Effect.succeed(false),
  saveFolder: () => Effect.void,
  retire: () => Effect.void,
};

export const InstaBoxThreadManager = Context.Reference<InstaBoxThreadManagerShape>(
  "@t3tools/server/InstaBoxThreadManager",
  { defaultValue: () => disabledManager },
);

/** The part of a box connection the manager uses. */
export type ThreadBox = Pick<
  BoxConnection,
  "alive" | "timings" | "units" | "folders" | "save" | "saveAll" | "forward" | "launch" | "close"
> & { readonly sync: Pick<BoxCheckoutSync, "reap"> };

export interface MakeInstaBoxThreadManagerOptions {
  readonly stateDir: string;
  readonly client: InstaBoxClient;
  readonly defaultEnabled: boolean;
  readonly keepSpare: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv | undefined;
  readonly connect: (input: {
    readonly threadId: string;
    readonly machineId: string;
    readonly image: string;
    readonly threadDir: string;
  }) => Effect.Effect<ThreadBox, InstaBoxApiError | BoxError>;
}

const attempt = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new BoxError({ step, detail: cause instanceof Error ? cause.message : String(cause) }),
  });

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
  const { stateDir, client, defaultEnabled, keepSpare, hostEnv, connect } = options;
  const layerScope = yield* Effect.scope;
  const nowIso = () => DateTime.formatIso(DateTime.nowUnsafe());
  const statePath = NodePath.join(stateDir, STATE_FILE_NAME);
  const threadDirOf = (threadId: string) => NodePath.join(stateDir, "boxes", hashOf(threadId));

  const records = new Map<string, InstaBoxThreadRecord>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const boxes = new Map<string, ThreadBox>();
  const unitThreads = new Map<string, string>();

  const persisted = readState(statePath);
  for (const [threadId, record] of Object.entries(persisted.threads)) records.set(threadId, record);
  let spare = persisted.spare;
  const persist = () => {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const payload: PersistedInstaBoxState = {
      version: 1,
      threads: Object.fromEntries(records),
      spare,
    };
    const next = `${statePath}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
    NodeFS.writeFileSync(next, JSON.stringify(payload, null, 2), { mode: 0o600 });
    NodeFS.renameSync(next, statePath);
  };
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

  const locked = <A, E>(threadId: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      let lock = locks.get(threadId);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(threadId, lock);
      }
      return lock.withPermits(1)(effect);
    });

  const report = (threadId: string, notes: ReadonlyArray<string>) =>
    Effect.forEach(notes, (note) => Effect.logWarning("Box save", { threadId, note }), {
      discard: true,
    });

  const spareLock = Semaphore.makeUnsafe(1);
  const createBox = Effect.fn("InstaBoxThreadManager.createBox")(function* (
    onAccepted: (box: Omit<SpareBox, "ready">) => void,
  ) {
    const image = yield* client.resolveBaseImage();
    const machineName = `t3-${NodeCrypto.randomUUID().slice(0, 13)}`;
    yield* client.createMachine({
      name: machineName,
      baseImage: image,
      metadata: { managedBy: "t3code" },
      onAccepted: (machineId) => onAccepted({ machineId, machineName, image: image.snapshotName }),
    });
  });

  /** Makes the next spare, on the newest image, once the last one is taken or outdated. */
  const stockSpare = spareLock
    .withPermits(1)(
      Effect.gen(function* () {
        if (!keepSpare) return;
        const image = yield* client.resolveBaseImage();
        if (spare?.ready && spare.image === image.snapshotName) return;
        if (spare !== undefined) {
          // Never used by a thread, so there is nothing in it to save.
          if ((yield* client.getMachine(spare.machineId)) !== null) {
            yield* client.deleteMachine(spare.machineId);
          }
          spare = undefined;
          persist();
        }
        let made: Omit<SpareBox, "ready"> | undefined;
        yield* createBox((box) => {
          made = box;
          spare = { ...box, ready: false };
          persist();
        });
        if (made === undefined) return;
        // A new disk loads as it is read. Reading what every start needs now is kept by the pause.
        yield* client.exec(made.machineId, { cmd: WARM_SCRIPT, timeoutSeconds: 120 });
        yield* client.suspendMachine(made.machineId);
        spare = { ...made, ready: true };
        persist();
      }),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not prepare a spare box; the next new thread waits for its own", {
          detail: error.message,
        }),
      ),
    );

  /** Gives a thread the spare, or makes it a box. Its id is on record before it starts. */
  const assignBox = Effect.fn("InstaBoxThreadManager.assignBox")(function* (threadId: string) {
    const assign = (box: Omit<SpareBox, "ready">) =>
      update(threadId, {
        machineId: box.machineId,
        machineName: box.machineName,
        image: box.image,
        folders: [],
        saved: true,
      });
    // Taken without the lock: a spare still being made must not hold a thread up.
    const taken = spare?.ready === true ? spare : undefined;
    if (taken !== undefined) {
      spare = undefined;
      assign(taken);
    } else {
      yield* createBox(assign);
    }
    yield* stockSpare.pipe(Effect.forkIn(layerScope));
  });

  const startBox = Effect.fn("InstaBoxThreadManager.startBox")(function* (machineId: string) {
    for (let waited = 0; waited < START_WAITS; waited += 1) {
      const machine = yield* client.getMachine(machineId);
      if (machine?.state === "running") return;
      if (machine?.state === "suspended" || machine?.state === "stopped") {
        yield* client.resumeMachine(machineId);
        return;
      }
      // Still being made or paused by an earlier request.
      yield* Effect.sleep("1 second");
    }
    return yield* new BoxError({ step: "starting", detail: "it did not start in three minutes" });
  });

  /** The thread's running, connected box; made, resumed or reconnected as needed. */
  const ready = Effect.fn("InstaBoxThreadManager.ready")(function* (threadId: string) {
    const open = boxes.get(threadId);
    if (open?.alive) return open;
    open?.close();
    boxes.delete(threadId);

    const existing = records.get(threadId);
    let machineId = existing?.machineId;
    if (machineId !== undefined && existing?.image === undefined) {
      yield* Effect.logWarning("Leaving a box from before this runtime as it is", {
        threadId,
        machineId,
      });
      machineId = undefined;
    }
    if (machineId !== undefined && (yield* client.getMachine(machineId)) === null) {
      if (existing?.saved === false) {
        yield* Effect.logError("A box disappeared before its last work was saved", {
          threadId,
          machineId,
        });
      }
      machineId = undefined;
    }
    if (machineId === undefined) yield* assignBox(threadId);
    const { machineId: id, image } = records.get(threadId)!;
    yield* startBox(id!);
    const box = yield* connect({
      threadId,
      machineId: id!,
      image: image!,
      threadDir: threadDirOf(threadId),
    });
    for (const folder of records.get(threadId)?.folders ?? []) box.folders.add(folder);
    boxes.set(threadId, box);
    return box;
  });

  const saveAll = Effect.fn("InstaBoxThreadManager.saveAll")(function* (
    threadId: string,
    box: ThreadBox,
  ) {
    yield* report(threadId, yield* attempt("saving its work", () => box.saveAll()));
    if (box.units.size === 0) update(threadId, { saved: true });
  });

  /** Saves, then pauses. The disk survives a pause, so work that could not be saved waits there. */
  const pause = Effect.fn("InstaBoxThreadManager.pause")(function* (
    threadId: string,
    box: ThreadBox,
  ) {
    yield* saveAll(threadId, box).pipe(
      Effect.catch((error) =>
        Effect.logError("A box was paused with unsaved work; it is kept", {
          threadId,
          detail: error.message,
        }),
      ),
    );
    boxes.delete(threadId);
    box.close();
    const machineId = records.get(threadId)?.machineId;
    if (machineId === undefined) return;
    yield* client.suspendMachine(machineId).pipe(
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
  )(function* ({ threadId, name, command, args, cwd, env, listenPort }) {
    if (NodePath.basename(command) === "agy") {
      return yield* new BoxError({
        step: "starting",
        detail:
          "Antigravity's Google sign-in stays on the server, and running only its commands in the box is not built yet. Use another provider in this thread for now.",
      });
    }
    if (cwd === undefined) {
      return yield* new BoxError({
        step: "starting",
        detail: `${name} did not say which folder it works in`,
      });
    }
    return yield* locked(
      threadId,
      Effect.gen(function* () {
        const box = yield* ready(threadId);
        const unit = `${UNIT_PREFIX}${hashOf(threadId)}:${NodeCrypto.randomUUID().slice(0, 8)}`;
        return yield* Effect.gen(function* () {
          update(threadId, {
            saved: false,
            retired: undefined,
            folders: [...new Set([...(records.get(threadId)?.folders ?? []), cwd])],
          });
          yield* report(threadId, yield* attempt("bringing its folder over", () => box.save(cwd)));
          if (listenPort !== undefined) {
            yield* attempt("opening its port", () => box.forward(listenPort));
          }
          yield* Effect.logInfo("A thread's box is ready", { threadId, name, ...box.timings });
          const launch = box.launch({ unit, name, command, cwd, env });
          unitThreads.set(unit, threadId);
          return { command: launch.command, args: [...launch.args, ...args], unit };
        }).pipe(Effect.tapCause(() => (box.units.size === 0 ? pause(threadId, box) : Effect.void)));
      }),
    );
  }, Effect.uninterruptible);

  const reap = (threadId: string, box: ThreadBox, unit: string) =>
    attempt("stopping its processes", () => box.sync.reap(unit)).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not stop a process in a box", { threadId, detail: error.message }),
      ),
    );

  const releaseUnit: InstaBoxThreadManagerShape["releaseUnit"] = Effect.fn(
    "InstaBoxThreadManager.releaseUnit",
  )(function* (unit) {
    const threadId = unitThreads.get(unit);
    if (threadId === undefined) return;
    yield* locked(
      threadId,
      Effect.gen(function* () {
        if (!unitThreads.delete(unit)) return;
        const box = boxes.get(threadId);
        if (box === undefined) return;
        if (box.alive) yield* reap(threadId, box, unit);
        box.units.delete(unit);
        if (box.units.size > 0) return;
        yield* pause(threadId, box);
      }),
    );
  }, Effect.uninterruptible);

  const saveFolder: InstaBoxThreadManagerShape["saveFolder"] = Effect.fn(
    "InstaBoxThreadManager.saveFolder",
  )(function* (cwd) {
    if (boxes.size === 0) return;
    const root = yield* attempt("finding its folder", () => BoxCheckoutSync.rootOf(cwd));
    if (root === null) return;
    for (const [threadId, box] of Array.from(boxes)) {
      for (const folder of Array.from(box.folders)) {
        if (folder !== root && !folder.startsWith(`${root}/`)) continue;
        yield* locked(
          threadId,
          Effect.gen(function* () {
            if (boxes.get(threadId) !== box) return;
            yield* report(threadId, yield* attempt("saving its work", () => box.save(folder)));
          }),
        );
      }
    }
  });

  const retireNow = Effect.fn("InstaBoxThreadManager.retireNow")(function* (threadId: string) {
    const record = records.get(threadId);
    if (record?.retired === undefined) return;
    if (record.machineId !== undefined && record.image !== undefined) {
      const machine = yield* client.getMachine(record.machineId);
      if (machine !== null) {
        if (record.saved !== true) {
          const box = yield* ready(threadId);
          for (const unit of box.units.keys()) unitThreads.delete(unit);
          yield* attempt("stopping its processes", () => box.sync.reap("*"));
          box.units.clear();
          yield* saveAll(threadId, box);
        }
        boxes.get(threadId)?.close();
        boxes.delete(threadId);
        yield* client.deleteMachine(record.machineId);
      }
    }
    if (record.retired === "archived") {
      update(threadId, { machineId: undefined, machineName: undefined, image: undefined });
      return;
    }
    records.delete(threadId);
    persist();
    // Files a sync set aside are the owner's; everything else here described the deleted box.
    NodeFS.rmSync(NodePath.join(threadDirOf(threadId), "opencode.db"), { force: true });
  });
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

  // Saves while agents run, so a lost box or server costs at most this long.
  yield* Effect.sleep(SAVE_INTERVAL).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(
          [...boxes],
          ([threadId, box]) =>
            locked(
              threadId,
              Effect.suspend(() =>
                boxes.get(threadId) === box && box.alive ? saveAll(threadId, box) : Effect.void,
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

  yield* stockSpare.pipe(Effect.forkIn(layerScope));

  // A server that stopped mid-run left boxes running; threads that continue reuse theirs first.
  yield* Effect.sleep("2 minutes").pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(
          [...records.values()].filter(({ machineId, image }) => machineId && image),
          ({ threadId, retired, machineId }) =>
            locked(
              threadId,
              Effect.gen(function* () {
                if (retired !== undefined) return yield* retireNow(threadId);
                if (boxes.has(threadId)) return;
                const machine = yield* client.getMachine(machineId!);
                if (machine?.state !== "running") return;
                yield* pause(threadId, yield* ready(threadId));
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.logError("Could not settle a box left by the last server; it is kept", {
                  threadId,
                  detail: error.message,
                }),
              ),
            ),
          { discard: true, concurrency: 2 },
        ),
      ),
    ),
    Effect.forkIn(layerScope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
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
    getThreadRecord: (threadId) => Effect.sync(() => records.get(threadId)),
    wrapCommand,
    releaseUnit,
    killThread: (threadId) =>
      Effect.suspend(() => {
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
    retire,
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
    const client = makeInstaBoxClient({
      apiKey,
      baseUrl: hostEnv.INSTABOX_API_BASE_URL,
      snapshotName: hostEnv.T3CODE_INSTABOX_SNAPSHOT ?? INSTABOX_DEFAULT_SNAPSHOT_NAME,
    });
    const boxesDir = NodePath.join(stateDir, "boxes");
    const gateway: BoxGateway = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startBoxGateway({ stateDir: NodePath.join(boxesDir, "gateway"), home, port: 0 }),
      ),
      (opened) => Effect.sync(opened.close),
    );
    const connect: MakeInstaBoxThreadManagerOptions["connect"] = Effect.fn(
      "InstaBoxThreadManager.connect",
    )(function* ({ threadId, machineId, image, threadDir }) {
      const issued = yield* client.createSshToken(machineId);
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
            threadId,
            address: { machineId, host: issued.host, port: issued.port, token: issued.token },
            home,
            threadDir,
            imageTime: imageTime(image),
            stateDir: NodePath.join(threadDir, machineId),
            attachmentsDir,
            keyFile: NodePath.join(boxesDir, "key"),
            loopbackPorts: [...new Set([port, gateway.port, ...ports])],
            gateway,
            keyFiles: [...openCodeKeyFiles(home).keys()],
            hostEnv,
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
    return yield* makeInstaBoxThreadManager({
      stateDir,
      client,
      defaultEnabled: true,
      keepSpare: true,
      hostEnv,
      connect,
    });
  }),
);
