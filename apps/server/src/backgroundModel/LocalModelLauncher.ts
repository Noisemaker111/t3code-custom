/**
 * Keeps the local background model server on 127.0.0.1:8088 up: restarted when the process T3
 * started exits, or on the first request that cannot reach it. One from another build is replaced
 * at startup. Never touches external endpoints and never leaves orphans on shutdown.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

const Health = Schema.Struct({ script: Schema.optionalKey(Schema.String) });

/** A server this young may still be loading its models. */
const LOADING_MILLIS = 90_000;
/** One that ran this long was working, so its next restart is immediate again. */
const STABLE_MILLIS = 60_000;
const MAX_BACKOFF_MILLIS = 60_000;
const STDERR_LINES_KEPT = 20;

let revive: Effect.Effect<void> = Effect.void;

/** For a caller that could not reach the model: starts it again if this server should run it. */
export const reviveLocalBackgroundModel: Effect.Effect<void> = Effect.suspend(() => revive);

const parseLocalPort = (
  endpoint: string,
): { readonly host: string; readonly port: number } | null => {
  try {
    const url = new URL(endpoint);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? { host: "127.0.0.1", port } : null;
  } catch {
    return null;
  }
};

/**
 * Ensures the local native-precision model server is running when configured for localhost
 * and installed on disk. Terminates only the process this server spawned when the scope closes.
 */
export const startLocalBackgroundModelIfInstalled: Effect.Effect<
  void,
  never,
  | Scope.Scope
  | ServerSettings.ServerSettingsService
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> = Effect.gen(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (settings === undefined || (!settings.semanticMemory && !settings.threadReview)) return;

  const target = parseLocalPort(settings.backgroundModelEndpoint);
  if (target === null) return;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;

  const modelDir =
    environment.T3_BACKGROUND_MODEL_DIR ??
    path.join(home, ".local", "share", "t3-background-model");
  // Beside the bundle in a build, under scripts/ when run from source.
  const candidates = yield* Effect.forEach(
    ["./background-model-server.py", "../../scripts/background-model-server.py"],
    (relative) => path.fromFileUrl(new URL(relative, import.meta.url)),
  );
  const [scriptPath] = yield* Effect.filter(candidates, (file) => fileSystem.exists(file));
  const { dbPath } = yield* ServerConfig.ServerConfig;

  if (!(yield* fileSystem.exists(path.join(modelDir, "bi_encoder", "model.onnx")))) {
    yield* Effect.logWarning("no background models on this machine; turns start without recall", {
      modelDir,
    });
    return;
  }
  if (scriptPath === undefined) {
    yield* Effect.logWarning("this build has no background model server script", { candidates });
    return;
  }

  // A host set up by the release keeps the model's Python packages beside the models.
  const [venvPython] = yield* Effect.filter(
    [path.join(modelDir, "venv", platform === "win32" ? "Scripts/python.exe" : "bin/python")],
    (file) => fileSystem.exists(file),
  );
  const python =
    environment.T3_BACKGROUND_MODEL_PYTHON ??
    venvPython ??
    (platform === "win32" ? "python" : "python3");

  const address = `http://${target.host}:${target.port}`;
  const running = http
    .execute(HttpClientRequest.get(`${address}/health`))
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
      Effect.timeout("3 seconds"),
      Effect.option,
    );

  const lock = yield* Semaphore.make(1);
  let child:
    | { readonly handle: ChildProcessSpawner.ChildProcessHandle; readonly startedAt: number }
    | undefined;
  let failures = 0;
  let notBefore = 0;

  const spawn = Effect.gen(function* () {
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        python,
        // -B: a release folder stays as it was installed.
        [
          "-B",
          scriptPath,
          "--host",
          target.host,
          "--port",
          String(target.port),
          "--model-dir",
          modelDir,
          "--database",
          dbPath,
        ],
        { cwd: modelDir, stdout: "ignore", stderr: "pipe" },
      ),
    );
    const startedAt = yield* Clock.currentTimeMillis;
    child = { handle, startedAt };
    yield* Effect.logInfo("started local native-precision background model server", {
      pid: handle.pid,
      host: target.host,
      port: target.port,
      modelDir,
    });
    return { handle, startedAt };
  });

  /** Waits for the process to end, then says why and starts the next one. */
  const watch = Effect.fnUntraced(function* (
    started: {
      readonly handle: ChildProcessSpawner.ChildProcessHandle;
      readonly startedAt: number;
    },
    ensure: Effect.Effect<void>,
  ) {
    const lastLines: Array<string> = [];
    const [, code] = yield* Effect.all(
      [
        started.handle.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.sync(() => {
              lastLines.push(line);
              if (lastLines.length > STDERR_LINES_KEPT) lastLines.shift();
            }),
          ),
          Effect.ignore,
        ),
        // Fails when a signal ended it, which is a crash like any other.
        started.handle.exitCode.pipe(Effect.option),
      ],
      { concurrency: 2 },
    );
    child = undefined;
    // Exit code 0 is another T3 server asking it to make way for its own.
    if (Option.isSome(code) && code.value === 0) return;
    const now = yield* Clock.currentTimeMillis;
    failures = now - started.startedAt >= STABLE_MILLIS ? 0 : failures + 1;
    const backoff = Math.min(1_000 * 2 ** failures, MAX_BACKOFF_MILLIS);
    notBefore = now + backoff;
    yield* Effect.logError("local background model server stopped; starting it again", {
      exitCode: Option.getOrNull(code),
      inMillis: backoff,
      stderr: lastLines.join("\n"),
    });
    yield* Effect.sleep(backoff);
    yield* ensure;
  });

  const ensureRunning = (atStartup: boolean): Effect.Effect<void> =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (child !== undefined) {
            if (now - child.startedAt < LOADING_MILLIS) return;
            // Hung: ending it lets its watcher start a fresh one.
            if (Option.isNone(yield* running)) yield* child.handle.kill().pipe(Effect.ignore);
            return;
          }
          if (now < notBefore) return;
          const health = yield* running;
          if (Option.isSome(health)) {
            // Only startup replaces another build's server, so two servers never take turns.
            if (!atStartup || health.value.script === scriptPath) return;
            yield* http
              .execute(HttpClientRequest.post(`${address}/shutdown`))
              .pipe(Effect.timeout("2 seconds"), Effect.ignore);
            const stopped = yield* running.pipe(
              Effect.repeat({
                until: Option.isNone,
                schedule: Schedule.spaced("200 millis"),
                times: 20,
              }),
            );
            if (Option.isSome(stopped)) {
              yield* Effect.logWarning("another background model server would not stop; using it", {
                address,
              });
              return;
            }
          }
          const started = yield* spawn.pipe(Effect.provideService(Scope.Scope, scope));
          yield* Effect.forkIn(watch(started, ensureRunning(false)), scope);
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("starting the local background model server failed", { cause }),
        ),
      );

  revive = Effect.forkIn(ensureRunning(false), scope).pipe(Effect.asVoid);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      revive = Effect.void;
    }),
  );
  yield* ensureRunning(true);
}).pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) =>
    Effect.logWarning("auto-starting local background model server failed", { cause }),
  ),
);
