// oxlint-disable effecttsgo/node-builtin-import -- reads ~/.secrets/instabox-api-key.txt on the host.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const INSTABOX_DEFAULT_BASE_URL = "https://api.instabox.sh/v1";
export const INSTABOX_DEFAULT_SNAPSHOT_NAME = "t3os-base";
const INSTABOX_API_KEY_RELATIVE_PATH = NodePath.join(".secrets", "instabox-api-key.txt");
const OPERATION_POLL_INTERVAL_MS = 100;
// A box from an image this account just saved has taken over a minute to start.
const OPERATION_POLL_MAX_ATTEMPTS = 1500;

const JsonStringCodec = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonStringCodec);
const decodeJson = Schema.decodeUnknownSync(JsonStringCodec);

export class InstaBoxApiError extends Schema.TaggedError<InstaBoxApiError>()("InstaBoxApiError", {
  status: Schema.Number,
  method: Schema.String,
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `InstaBox API ${this.method} ${this.path} failed (${this.status}): ${this.detail}`;
  }
}

const isInstaBoxApiError = Schema.is(InstaBoxApiError);

export interface InstaBoxMachine {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly desiredState?: string | undefined;
  readonly metadata?: Record<string, string> | undefined;
}

export interface InstaBoxOperation {
  readonly id: string;
  readonly machineId: string;
  readonly type: string;
  readonly state: string;
  readonly error?: unknown;
  readonly machine?: InstaBoxMachine | undefined;
}

export interface InstaBoxSnapshot {
  readonly id: string;
  readonly name?: string | undefined;
  readonly status?: string | undefined;
  readonly createdAt?: string | undefined;
}

export interface InstaBoxSshToken {
  readonly id: string;
  readonly machineId: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly command: string;
  readonly expiresAt: string;
}

export interface InstaBoxExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly oomKilled: boolean;
}

export interface InstaBoxBaseImage {
  readonly snapshotId: string;
  readonly snapshotName: string;
}

export interface InstaBoxClientConfig {
  readonly apiKey: string;
  readonly baseUrl?: string | undefined;
  readonly snapshotName?: string | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly pollIntervalMs?: number | undefined;
}

/** InstaBox's own count, which runs up to about an hour behind. */
export interface InstaBoxUsage {
  readonly costUsd: number;
  /** The plan's credit and the credit bought on top of it. */
  readonly includedUsd: number;
  /** Epoch milliseconds up to which `costUsd` counts. */
  readonly countedUntil: number;
  readonly allocatedDiskGiB: number;
  readonly includedDiskGiB: number;
  /** Share of the included starts left, in the tightest window; past it each one costs extra. */
  readonly startsLeftShare: number;
}

export interface InstaBoxClient {
  /** True for a box on a server of our own, which costs nothing. */
  readonly owns?: ((machineId: string) => boolean) | undefined;
  /** True while such a server has a place free, so the next box is made there. */
  readonly ownRoom?: Effect.Effect<boolean> | undefined;
  readonly usage: () => Effect.Effect<InstaBoxUsage, InstaBoxApiError>;
  readonly resolveBaseImage: () => Effect.Effect<InstaBoxBaseImage, InstaBoxApiError>;
  readonly createMachine: (input: {
    readonly name: string;
    readonly baseImage: InstaBoxBaseImage;
    readonly metadata?: Record<string, string> | undefined;
    /** Called with the new machine's id before it has started, so no failure can lose track of it. */
    readonly onAccepted?: ((machineId: string) => void) | undefined;
  }) => Effect.Effect<InstaBoxMachine, InstaBoxApiError>;
  readonly getMachine: (
    machineId: string,
  ) => Effect.Effect<InstaBoxMachine | null, InstaBoxApiError>;
  readonly resumeMachine: (machineId: string) => Effect.Effect<InstaBoxMachine, InstaBoxApiError>;
  readonly suspendMachine: (machineId: string) => Effect.Effect<void, InstaBoxApiError>;
  readonly deleteMachine: (machineId: string) => Effect.Effect<void, InstaBoxApiError>;
  readonly createSshToken: (machineId: string) => Effect.Effect<InstaBoxSshToken, InstaBoxApiError>;
  readonly exec: (
    machineId: string,
    input: {
      readonly cmd?: string | undefined;
      readonly argv?: ReadonlyArray<string> | undefined;
      readonly cwd?: string | undefined;
      readonly envs?: Record<string, string> | undefined;
      readonly timeoutSeconds?: number | undefined;
    },
  ) => Effect.Effect<InstaBoxExecResult, InstaBoxApiError>;
}

/** Loads the InstaBox API key from `INSTABOX_API_KEY` or `~/.secrets/instabox-api-key.txt`. */
export function loadInstaBoxApiKey(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME || NodeOS.homedir(),
): string | null {
  const fromEnv = env.INSTABOX_API_KEY?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const keyPath = NodePath.join(homeDir, INSTABOX_API_KEY_RELATIVE_PATH);
  try {
    const raw = NodeFS.readFileSync(keyPath, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function makeInstaBoxClient(config: InstaBoxClientConfig): InstaBoxClient {
  const baseUrl = (config.baseUrl ?? INSTABOX_DEFAULT_BASE_URL).replace(/\/+$/u, "");
  const snapshotName = config.snapshotName ?? INSTABOX_DEFAULT_SNAPSHOT_NAME;
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const pollIntervalMs = config.pollIntervalMs ?? OPERATION_POLL_INTERVAL_MS;

  const request = <T>(
    method: string,
    path: string,
    options?: {
      readonly body?: unknown;
      readonly idempotent?: boolean | undefined;
      readonly headers?: Record<string, string> | undefined;
      readonly allow404?: boolean | undefined;
    },
  ): Effect.Effect<T, InstaBoxApiError> =>
    Effect.tryPromise({
      try: async () => {
        const headers: Record<string, string> = {
          "X-API-Key": config.apiKey,
          Accept: "application/json",
          ...options?.headers,
        };
        if (options?.idempotent) {
          headers["Idempotency-Key"] = NodeCrypto.randomUUID();
        }
        let body: string | undefined;
        if (options?.body !== undefined) {
          headers["Content-Type"] = "application/json";
          body = encodeJson(options.body);
        }
        const response = await fetchImpl(`${baseUrl}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        });
        if (options?.allow404 && response.status === 404) {
          return null as T;
        }
        const text = await response.text();
        if (!response.ok) {
          throw new InstaBoxApiError({
            status: response.status,
            method,
            path,
            detail: text.slice(0, 400) || response.statusText,
          });
        }
        return (text.length > 0 ? decodeJson(text) : null) as T;
      },
      catch: (cause) =>
        isInstaBoxApiError(cause)
          ? cause
          : new InstaBoxApiError({
              status: 0,
              method,
              path,
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
    });

  const waitForOperation = Effect.fn("InstaBoxClient.waitForOperation")(function* (
    operationId: string,
  ) {
    for (let attempt = 0; attempt < OPERATION_POLL_MAX_ATTEMPTS; attempt += 1) {
      const op = yield* request<InstaBoxOperation>("GET", `/operations/${operationId}`);
      if (op.state === "succeeded") return op;
      if (op.state === "failed" || op.state === "canceled") {
        return yield* new InstaBoxApiError({
          status: 500,
          method: "GET",
          path: `/operations/${operationId}`,
          detail: `operation ${op.type} ${op.state}: ${encodeJson(op.error ?? null)}`,
        });
      }
      yield* Effect.sleep(`${pollIntervalMs} millis`);
    }
    return yield* new InstaBoxApiError({
      status: 408,
      method: "GET",
      path: `/operations/${operationId}`,
      detail: "operation timed out",
    });
  });

  const getMachine = (machineId: string) =>
    request<InstaBoxMachine | null>("GET", `/machines/${machineId}`, { allow404: true });

  // The refresh command saves `<name>-<time>`. A bare template has none of the projects or programs,
  // so having no image is an error rather than an empty box.
  const resolveBaseImage: InstaBoxClient["resolveBaseImage"] = Effect.fn(
    "InstaBoxClient.resolveBaseImage",
  )(function* () {
    const response = yield* request<{ readonly snapshots?: ReadonlyArray<InstaBoxSnapshot> }>(
      "GET",
      "/snapshots",
    );
    const newest = (response.snapshots ?? [])
      .filter((snap) => snap.name?.startsWith(`${snapshotName}-`) && snap.status === "ready")
      .toSorted((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
    if (newest?.name === undefined) {
      return yield* new InstaBoxApiError({
        status: 404,
        method: "GET",
        path: "/snapshots",
        detail: `no ready ${snapshotName}-* image; run scripts/box-snapshot.mjs on the server`,
      });
    }
    return { snapshotId: newest.id, snapshotName: newest.name };
  });

  const createMachine: InstaBoxClient["createMachine"] = Effect.fn("InstaBoxClient.createMachine")(
    function* ({ name, baseImage, metadata, onAccepted }) {
      const payload = {
        name,
        snapshotId: baseImage.snapshotId,
        ...(metadata ? { metadata } : {}),
      };
      const op = yield* request<InstaBoxOperation>("POST", "/machines", {
        body: payload,
        idempotent: true,
      });
      onAccepted?.(op.machineId);
      const done = yield* waitForOperation(op.id);
      if (done.machine !== undefined) return done.machine;
      const fetched = yield* getMachine(op.machineId);
      if (fetched !== null) return fetched;
      return yield* new InstaBoxApiError({
        status: 500,
        method: "POST",
        path: "/machines",
        detail: `machine ${op.machineId} missing after create succeeded`,
      });
    },
  );

  const resumeMachine: InstaBoxClient["resumeMachine"] = Effect.fn("InstaBoxClient.resumeMachine")(
    function* (machineId) {
      const op = yield* request<InstaBoxOperation>("POST", `/machines/${machineId}/resume`, {
        body: {},
        idempotent: true,
      });
      const done = yield* waitForOperation(op.id);
      if (done.machine !== undefined) return done.machine;
      const fetched = yield* getMachine(machineId);
      if (fetched !== null) return fetched;
      return yield* new InstaBoxApiError({
        status: 500,
        method: "POST",
        path: `/machines/${machineId}/resume`,
        detail: `machine ${machineId} missing after resume succeeded`,
      });
    },
  );

  const suspendMachine: InstaBoxClient["suspendMachine"] = Effect.fn(
    "InstaBoxClient.suspendMachine",
  )(function* (machineId) {
    const op = yield* request<InstaBoxOperation>("POST", `/machines/${machineId}/suspend`, {
      body: {},
      idempotent: true,
    });
    yield* waitForOperation(op.id);
  });

  const deleteMachine: InstaBoxClient["deleteMachine"] = Effect.fn("InstaBoxClient.deleteMachine")(
    function* (machineId) {
      const op = yield* request<InstaBoxOperation>("DELETE", `/machines/${machineId}`, {
        idempotent: true,
        headers: { "X-Confirm-Delete": machineId },
      });
      yield* waitForOperation(op.id);
    },
  );

  const usage: InstaBoxClient["usage"] = () =>
    request<{
      readonly cost: {
        readonly costUSD: number;
        readonly allowanceUSD: number;
        readonly creditsUsedUSD?: number;
        readonly creditGrants?: ReadonlyArray<{ readonly remainingUSD: number }>;
        readonly ratedUntil: string;
        readonly allocatedDiskGiB: number;
        readonly includedDiskGiB: number;
        readonly starts: {
          readonly windows: ReadonlyArray<{ readonly included: number; readonly used: number }>;
        };
      };
    }>("GET", "/usage").pipe(
      Effect.map(({ cost }) => ({
        costUsd: cost.costUSD,
        includedUsd: (cost.creditGrants ?? []).reduce(
          (sum, { remainingUSD }) => sum + remainingUSD,
          cost.allowanceUSD + (cost.creditsUsedUSD ?? 0),
        ),
        countedUntil: Date.parse(cost.ratedUntil),
        allocatedDiskGiB: cost.allocatedDiskGiB,
        includedDiskGiB: cost.includedDiskGiB,
        startsLeftShare: Math.min(
          ...cost.starts.windows.map(({ included, used }) => (included - used) / included),
        ),
      })),
    );

  const createSshToken: InstaBoxClient["createSshToken"] = (machineId) =>
    request<InstaBoxSshToken>("POST", `/machines/${machineId}/ssh-tokens`, {
      body: {},
      idempotent: true,
    });

  const exec: InstaBoxClient["exec"] = (machineId, input) =>
    request<InstaBoxExecResult>("POST", `/machines/${machineId}/exec`, {
      body: input,
    });

  return {
    usage,
    resolveBaseImage,
    createMachine,
    getMachine,
    resumeMachine,
    suspendMachine,
    deleteMachine,
    createSshToken,
    exec,
  };
}
