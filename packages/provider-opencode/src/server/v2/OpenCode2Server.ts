import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
// One OpenCode 2 process serves all directories; share it across instance threads.
import type { OpenCodeClient } from "@opencode/client/effect";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "../OpenCodeServerOwner.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";

const INFO_TIMEOUT_MS = 5_000;

export interface OpenCode2Connection extends OpenCode2Client.OpenCode2Api {
  readonly url: string;
  readonly version: string;
  readonly external: boolean;
  /** Only owned processes have an authoritative lifetime signal. */
  readonly processExit?: Effect.Effect<void>;
}

type WithConnection = <A, E, R>(
  use: (connection: OpenCode2Connection) => Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;

export class OpenCode2Server extends Context.Service<
  OpenCode2Server,
  {
    readonly withConnection: WithConnection;
    /**
     * A server for one thread, where threads run on machines of their own; otherwise this one.
     * It stops with the caller's scope.
     */
    readonly forThread: (
      threadId: string,
      directory: string,
    ) => Effect.Effect<{ readonly withConnection: WithConnection }, never, Scope.Scope>;
    /** Drops a configured server's verified connection, so the next use reads its version again. */
    readonly forget: Effect.Effect<void>;
    /** Stops an owned server no one is borrowing; a configured server is not T3's to stop. */
    readonly closeIdle: Effect.Effect<void>;
    /** Each newly verified connection; borrowing a running server publishes nothing. */
    readonly connections: Stream.Stream<OpenCode2Connection>;
  }
>()("@t3tools/provider-opencode/server/v2/OpenCode2Server") {}

/**
 * OpenCode 2 always requires one and prints a generated one to stdout
 * otherwise, so T3 supplies its own and keeps it in memory.
 */
const generatePassword = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(32);
  return Redacted.make(Base64Url.encode(bytes), { label: "OPENCODE_PASSWORD" });
});

const decodeInlineConfig = Schema.decodeOption(fromLenientJson(Schema.Unknown));

/** OPENCODE_PASSWORD overrides OPENCODE_SERVER_PASSWORD; drop the inherited 1.x variable. */
const serverEnvironment = (
  environment: NodeJS.ProcessEnv,
  password: Redacted.Redacted,
  disableBackgroundCompaction: boolean,
): NodeJS.ProcessEnv => {
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...rest } = environment;
  const env: NodeJS.ProcessEnv = { ...rest, OPENCODE_PASSWORD: Redacted.value(password) };
  // OpenCode 2.3.1+ precomputes by default. When enabled, leave its own config
  // (including explicit opt-outs) alone. Never replace unrecognized inline config.
  if (disableBackgroundCompaction) {
    const config = Option.getOrUndefined(decodeInlineConfig(env.OPENCODE_CONFIG_CONTENT ?? "{}"));
    if (
      P.isReadonlyObject(config) &&
      (config.compaction === undefined || P.isReadonlyObject(config.compaction))
    ) {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        ...config,
        compaction: { ...config.compaction, background: false },
      });
    }
  }
  return env;
};

export const httpFailureOf = (cause: unknown): HttpClientError.HttpClientError | undefined => {
  if (HttpClientError.isHttpClientError(cause)) return cause;
  if (
    P.isTagged(cause, "ClientError") &&
    P.hasProperty(cause, "cause") &&
    HttpClientError.isHttpClientError(cause.cause)
  ) {
    return cause.cause;
  }
  return undefined;
};

// Empty 401s still reject passwords; undecodable 2xx may be 1.x HTML, not OpenCode 2.
const describeInfoFailure = (cause: unknown) => {
  const failure = httpFailureOf(cause);
  if (failure?.reason._tag === "TransportError") {
    return "Could not reach the OpenCode server.";
  }
  const status = failure?.response?.status;
  if (status === 401) return "The OpenCode server rejected the server password.";
  if (status !== undefined && (status < 200 || status >= 300)) {
    return `The OpenCode server returned HTTP ${status}.`;
  }
  return "The server is not an OpenCode 2 server.";
};

/** Only server info proves readiness; keep credential-bearing failure details out of client text. */
const verifyServer = (client: OpenCodeClient, environment?: NodeJS.ProcessEnv) =>
  client.server.info().pipe(
    Effect.timeoutOrElse({
      duration: resolveProviderProbeTimeoutMs("opencode", INFO_TIMEOUT_MS, environment),
      orElse: () =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "Timed out waiting for the OpenCode server.",
          }),
        ),
    }),
    Effect.catchTags({
      UnauthorizedError: (cause) =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "The OpenCode server rejected the server password.",
            cause,
          }),
        ),
    }),
    Effect.mapError((cause) =>
      OpenCodeRuntime.isOpenCodeRuntimeError(cause)
        ? cause
        : new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: describeInfoFailure(cause),
            cause,
          }),
    ),
    Effect.map((info) => info.version),
  );

export const make = Effect.fn("OpenCode2Server.make")(function* (input: {
  readonly binaryPath: string;
  readonly serverUrl: string;
  readonly serverPassword: string;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly disableBackgroundCompaction?: Effect.Effect<boolean>;
}) {
  const opencode = yield* OpenCode2Client.OpenCode2Client;
  const connectTo = Effect.fn("OpenCode2Server.connectTo")(function* (
    url: string,
    password: Redacted.Redacted,
    external: boolean,
  ) {
    const api = yield* opencode.connect({ baseUrl: url, password });
    const version = yield* verifyServer(api.client, input.environment);
    return { ...api, url, version, external } satisfies OpenCode2Connection;
  });
  const { perThreadProcesses } = yield* AgentScope;
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  let latest: OpenCode2Connection | undefined;
  const verified = yield* Effect.acquireRelease(
    PubSub.unbounded<OpenCode2Connection>(),
    PubSub.shutdown,
  );
  const connections = Stream.fromPubSub(verified);
  const remember = (connection: OpenCode2Connection) =>
    Effect.suspend(() => {
      latest = connection;
      return PubSub.publish(verified, connection);
    }).pipe(Effect.as(connection.version));

  const serverUrl = input.serverUrl.trim();
  if (serverUrl.length > 0) {
    const connect = connectTo(serverUrl, Redacted.make(input.serverPassword), true).pipe(
      Effect.tap(remember),
    );
    const withConnection: WithConnection = Effect.fn("OpenCode2Server.withConnection")(
      function (use) {
        return Effect.suspend(() => (latest === undefined ? connect : Effect.succeed(latest))).pipe(
          Effect.flatMap(use),
        );
      },
    );
    return OpenCode2Server.of({
      withConnection,
      forThread: Effect.fn("OpenCode2Server.forThread")(() => Effect.succeed({ withConnection })),
      forget: Effect.sync(() => {
        latest = undefined;
      }),
      closeIdle: Effect.void,
      connections,
    });
  }

  const password = yield* generatePassword;
  const own = Effect.fn("OpenCode2Server.own")(function* (
    directory: string,
    threadId: string | undefined,
    onVerified: (connection: OpenCode2Connection) => Effect.Effect<string>,
  ) {
    let current: OpenCode2Connection | undefined;
    const owner = yield* OpenCodeServerOwner.make({
      binaryPath: input.binaryPath,
      directory,
      ...(threadId === undefined ? {} : { threadId }),
      environment: Effect.map(
        input.disableBackgroundCompaction ?? Effect.succeed(false),
        (disable) => ({
          ...serverEnvironment(input.environment, password, disable),
          // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
          ...(threadId === undefined ? {} : { T3CODE_THREAD_ID: threadId }),
        }),
      ),
      verify: (url) =>
        connectTo(url, password, false).pipe(
          Effect.tap((connection) =>
            Effect.sync(() => {
              current = connection;
            }),
          ),
          Effect.flatMap(onVerified),
        ),
    }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
    const withConnection: WithConnection = Effect.fn("OpenCode2Server.withConnection")(
      function (use) {
        return owner.withServer((server) =>
          current?.url === server.url
            ? use({ ...current, processExit: server.exitCode.pipe(Effect.asVoid) })
            : Effect.die(new Error("OpenCode 2 server was lent before verification.")),
        );
      },
    );
    return { withConnection, closeIdle: owner.closeIdle };
  });

  const { withConnection, closeIdle } = yield* own(input.directory, undefined, remember);
  return OpenCode2Server.of({
    withConnection,
    forThread: Effect.fn("OpenCode2Server.forThread")(function* (threadId, directory) {
      if (!perThreadProcesses) return { withConnection };
      return yield* own(directory, threadId, (connection) => Effect.succeed(connection.version));
    }),
    forget: Effect.void,
    closeIdle,
    connections,
  });
});
