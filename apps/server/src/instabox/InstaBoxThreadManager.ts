// oxlint-disable effecttsgo/node-builtin-import -- persists thread sandbox map in T3 stateDir.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { AgentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import {
  type InstaBoxApiError,
  type InstaBoxClient,
  INSTABOX_DEFAULT_SNAPSHOT_NAME,
  INSTABOX_DEFAULT_TEMPLATE_ID,
  loadInstaBoxApiKey,
  makeInstaBoxClient,
} from "./InstaBoxClient.ts";

export type ThreadExecutionHost = "instabox" | "local";

export interface InstaBoxThreadRecord {
  readonly threadId: string;
  readonly executionHost: ThreadExecutionHost;
  readonly machineId?: string | undefined;
  readonly machineName?: string | undefined;
  readonly sshHost?: string | undefined;
  readonly sshPort?: number | undefined;
  readonly sshToken?: string | undefined;
  readonly sshTokenExpiresAt?: string | undefined;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

interface PersistedInstaBoxState {
  readonly version: 1;
  readonly threads: Record<string, InstaBoxThreadRecord>;
}

const STATE_FILE_NAME = "instabox-threads.json";
const SSH_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const UNIT_PREFIX = "instabox:";

/**
 * Env vars safe and useful to forward into the InstaBox VM.
 * Never forwards INSTABOX_API_KEY or host-local 127.0.0.1 URLs.
 */
const FORWARDED_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_TASK_LIST_ID",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "T3CODE_THREAD_ID",
]);

const REMOTE_BINARY_BASENAMES = new Set(["claude", "codex", "opencode", "node", "bun"]);

// POSIX-quotes all args (including SDK-appended ones) and execs ssh directly for clean stdio/signals.
const INSTABOX_SSH_WRAPPER_SCRIPT = [
  'ssh_bin="$1"; ssh_port="$2"; ssh_target="$3"; prelude="$4"; shift 4',
  'remote_args=""',
  'for arg in "$@"; do',
  String.raw`  escaped=$(printf "%s" "$arg" | sed "s/'/'\\\\''/g")`,
  "  remote_args=\"$remote_args '$escaped'\"",
  "done",
  'exec "$ssh_bin" -T -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -p "$ssh_port" "$ssh_target" "${prelude}${remote_args}"',
].join("\n");

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function machineNameForThread(threadId: string): string {
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 12);
  return `t3-${hash}`;
}

function remoteCommandFor(command: string): string {
  const base = NodePath.basename(command);
  return REMOTE_BINARY_BASENAMES.has(base) ? base : command;
}

function buildRemotePrelude(env: NodeJS.ProcessEnv | undefined): string {
  const exports: Array<string> = [
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    "mkdir -p /data/workspace && cd /data/workspace",
  ];
  if (env !== undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || value.length === 0) continue;
      if (FORWARDED_ENV_KEYS.has(key)) {
        exports.push(`export ${key}=${quoteShell(value)}`);
      }
    }
    const baseUrl = env.T3CODE_INSTABOX_ANTHROPIC_BASE_URL?.trim();
    if (baseUrl) {
      exports.push(`export ANTHROPIC_BASE_URL=${quoteShell(baseUrl)}`);
    }
  }
  return `${exports.join(" && ")} && exec`;
}

export function isInstaBoxUnit(unit: string): boolean {
  return unit.startsWith(UNIT_PREFIX);
}

export interface InstaBoxThreadManagerShape {
  readonly enabled: boolean;
  readonly setExecutionHost: (threadId: string, host: ThreadExecutionHost) => Effect.Effect<void>;
  readonly shouldUseInstaBox: (
    threadId: string,
    env?: NodeJS.ProcessEnv | undefined,
  ) => Effect.Effect<boolean>;
  readonly getThreadRecord: (threadId: string) => Effect.Effect<InstaBoxThreadRecord | undefined>;
  readonly wrapCommand: (input: {
    readonly threadId: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly shell: string;
    readonly sshBin?: string | undefined;
  }) => Effect.Effect<AgentScopeCommand, InstaBoxApiError>;
  readonly releaseUnit: (unit: string) => Effect.Effect<void>;
  readonly suspendThread: (threadId: string) => Effect.Effect<boolean>;
}

const disabledManager: InstaBoxThreadManagerShape = {
  enabled: false,
  setExecutionHost: () => Effect.void,
  shouldUseInstaBox: () => Effect.succeed(false),
  getThreadRecord: () => Effect.undefined,
  wrapCommand: ({ command, args }) => Effect.succeed({ command, args }),
  releaseUnit: () => Effect.void,
  suspendThread: () => Effect.succeed(false),
};

export const InstaBoxThreadManager = Context.Reference<InstaBoxThreadManagerShape>(
  "@t3tools/server/InstaBoxThreadManager",
  { defaultValue: () => disabledManager },
);

export interface MakeInstaBoxThreadManagerOptions {
  readonly stateDir: string;
  readonly client: InstaBoxClient;
  readonly defaultEnabled: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export function makeInstaBoxThreadManager(
  options: MakeInstaBoxThreadManagerOptions,
): InstaBoxThreadManagerShape {
  const { stateDir, client, defaultEnabled, hostEnv } = options;
  const nowMs = options.nowMs ?? (() => DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const nowIso = () => DateTime.formatIso(DateTime.makeUnsafe(nowMs()));
  const statePath = NodePath.join(stateDir, STATE_FILE_NAME);

  const records = new Map<string, InstaBoxThreadRecord>();
  const threadLocks = new Map<string, Semaphore.Semaphore>();
  const activeUnitsByThread = new Map<string, Set<string>>();
  const unitToThread = new Map<string, string>();

  const loadPersisted = () => {
    try {
      const raw = NodeFS.readFileSync(statePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedInstaBoxState;
      if (parsed && parsed.version === 1 && parsed.threads && typeof parsed.threads === "object") {
        for (const [threadId, record] of Object.entries(parsed.threads)) {
          records.set(threadId, record);
        }
      }
    } catch {
      // First boot or no persisted state yet.
    }
  };
  loadPersisted();

  const persist = () => {
    try {
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const payload: PersistedInstaBoxState = {
        version: 1,
        threads: Object.fromEntries(records),
      };
      const tmp = `${statePath}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
      NodeFS.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      NodeFS.renameSync(tmp, statePath);
    } catch {
      // Best-effort persistence; in-memory state remains authoritative.
    }
  };

  const lockFor = (threadId: string) => {
    let sem = threadLocks.get(threadId);
    if (sem === undefined) {
      sem = Semaphore.makeUnsafe(1);
      threadLocks.set(threadId, sem);
    }
    return sem;
  };

  const tokenIsFresh = (expiresAt: string | undefined): boolean => {
    if (expiresAt === undefined) return false;
    const expiryMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiryMs)) return false;
    return expiryMs - nowMs() > SSH_TOKEN_REFRESH_MARGIN_MS;
  };

  const ensureRunning = (threadId: string) =>
    lockFor(threadId).withPermits(1)(
      Effect.gen(function* () {
        const timestamp = nowIso();
        const existing = records.get(threadId);
        let machineId = existing?.machineId;
        let machineName = existing?.machineName ?? machineNameForThread(threadId);

        if (machineId !== undefined) {
          const machine = yield* client.getMachine(machineId);
          if (machine === null) {
            machineId = undefined;
          } else if (machine.state === "suspended" || machine.state === "stopped") {
            yield* Effect.logInfo("Resuming suspended InstaBox VM for thread", {
              threadId,
              machineId,
              previousState: machine.state,
            });
            yield* client.resumeMachine(machineId);
          }
        }

        if (machineId === undefined) {
          const baseImage = yield* client.resolveBaseImage();
          machineName = machineNameForThread(threadId);
          yield* Effect.logInfo("Provisioning InstaBox VM for thread", {
            threadId,
            machineName,
            baseImage,
          });
          const created = yield* client.createMachine({
            name: machineName,
            baseImage,
            metadata: { threadId, managedBy: "t3code" },
          });
          machineId = created.id;
        }

        let sshHost = existing?.machineId === machineId ? existing.sshHost : undefined;
        let sshPort = existing?.machineId === machineId ? existing.sshPort : undefined;
        let sshToken = existing?.machineId === machineId ? existing.sshToken : undefined;
        let sshTokenExpiresAt =
          existing?.machineId === machineId ? existing.sshTokenExpiresAt : undefined;

        if (!sshHost || !sshPort || !sshToken || !tokenIsFresh(sshTokenExpiresAt)) {
          const issued = yield* client.createSshToken(machineId);
          sshHost = issued.host;
          sshPort = issued.port;
          sshToken = issued.token;
          sshTokenExpiresAt = issued.expiresAt;
        }

        const updated: InstaBoxThreadRecord = {
          threadId,
          executionHost: "instabox",
          machineId,
          machineName,
          sshHost,
          sshPort,
          sshToken,
          sshTokenExpiresAt,
          createdAt: existing?.createdAt ?? timestamp,
          lastUsedAt: timestamp,
        };
        records.set(threadId, updated);
        persist();
        return {
          machineId,
          sshHost,
          sshPort,
          sshToken,
        };
      }),
    );

  const suspendThread: InstaBoxThreadManagerShape["suspendThread"] = (threadId) =>
    lockFor(threadId).withPermits(1)(
      Effect.gen(function* () {
        const existing = records.get(threadId);
        if (existing?.machineId === undefined) return false;
        const machine = yield* client
          .getMachine(existing.machineId)
          .pipe(Effect.orElseSucceed(() => null));
        if (machine === null || machine.state === "suspended" || machine.state === "stopped") {
          return false;
        }
        yield* Effect.logInfo("Suspending idle InstaBox VM for thread", {
          threadId,
          machineId: existing.machineId,
        });
        const suspended = yield* client.suspendMachine(existing.machineId).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to suspend idle InstaBox VM", {
              threadId,
              machineId: existing.machineId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        return suspended;
      }),
    );

  const wrapCommand: InstaBoxThreadManagerShape["wrapCommand"] = Effect.fn(
    "InstaBoxThreadManager.wrapCommand",
  )(function* ({ threadId, command, args, env, shell, sshBin = "ssh" }) {
    const connection = yield* ensureRunning(threadId);
    const unit = `${UNIT_PREFIX}${connection.machineId}:${NodeCrypto.randomUUID().slice(0, 8)}`;
    unitToThread.set(unit, threadId);
    let units = activeUnitsByThread.get(threadId);
    if (units === undefined) {
      units = new Set();
      activeUnitsByThread.set(threadId, units);
    }
    units.add(unit);

    const remoteCmd = remoteCommandFor(command);
    const prelude = buildRemotePrelude(env);
    return {
      command: shell,
      args: [
        "-c",
        INSTABOX_SSH_WRAPPER_SCRIPT,
        "t3-instabox",
        sshBin,
        String(connection.sshPort),
        `${connection.sshToken}@${connection.sshHost}`,
        prelude,
        remoteCmd,
        ...args,
      ],
      unit,
      shell,
    } satisfies AgentScopeCommand;
  });

  const releaseUnit: InstaBoxThreadManagerShape["releaseUnit"] = Effect.fn(
    "InstaBoxThreadManager.releaseUnit",
  )(function* (unit) {
    const threadId = unitToThread.get(unit);
    unitToThread.delete(unit);
    if (threadId === undefined) return;
    const units = activeUnitsByThread.get(threadId);
    units?.delete(unit);
    if (units !== undefined && units.size > 0) return;
    activeUnitsByThread.delete(threadId);
    yield* suspendThread(threadId);
  });

  return {
    enabled: true,
    setExecutionHost: (threadId, host) =>
      Effect.sync(() => {
        const timestamp = nowIso();
        const existing = records.get(threadId);
        records.set(threadId, {
          ...(existing ?? { threadId, createdAt: timestamp }),
          executionHost: host,
          lastUsedAt: timestamp,
        });
        persist();
      }),
    shouldUseInstaBox: (threadId, env) =>
      Effect.sync(() => {
        if (env?.T3CODE_INSTABOX === "0" || hostEnv?.T3CODE_INSTABOX === "0") {
          return false;
        }
        const existing = records.get(threadId);
        if (existing?.executionHost === "local") return false;
        if (existing?.executionHost === "instabox") return true;
        return defaultEnabled;
      }),
    getThreadRecord: (threadId) => Effect.sync(() => records.get(threadId)),
    wrapCommand,
    releaseUnit,
    suspendThread,
  };
}

export const layer = Layer.effect(
  InstaBoxThreadManager,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    if (hostEnv.T3CODE_INSTABOX === "0") {
      return disabledManager;
    }
    const apiKey = loadInstaBoxApiKey(hostEnv);
    if (apiKey === null) {
      return disabledManager;
    }
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const client = makeInstaBoxClient({
      apiKey,
      baseUrl: hostEnv.INSTABOX_API_BASE_URL,
      snapshotName: hostEnv.T3CODE_INSTABOX_SNAPSHOT ?? INSTABOX_DEFAULT_SNAPSHOT_NAME,
      templateId: hostEnv.T3CODE_INSTABOX_TEMPLATE ?? INSTABOX_DEFAULT_TEMPLATE_ID,
    });
    const defaultEnabled = platform === "linux" || hostEnv.T3CODE_INSTABOX === "1";
    return makeInstaBoxThreadManager({
      stateDir,
      client,
      defaultEnabled,
      hostEnv,
    });
  }),
);
