/**
 * Auto-starts the local native-precision background model server on 127.0.0.1:8088 when T3 runs
 * with the default local endpoint and the trained models exist under ~/.local/share/t3-background-model.
 * The server script is the one shipped with this build; one started by another build is replaced.
 * Never touches external endpoints and never leaves orphan child processes on shutdown.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

const Health = Schema.Struct({ script: Schema.optionalKey(Schema.String) });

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
  const recallModel = path.join(modelDir, "bi_encoder", "model.onnx");

  if (!(yield* fileSystem.exists(recallModel))) return;
  if (scriptPath === undefined) {
    yield* Effect.logWarning("this build has no background model server script", { candidates });
    return;
  }

  const address = `http://${target.host}:${target.port}`;
  const running = http
    .execute(HttpClientRequest.get(`${address}/health`))
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
      Effect.timeout("500 millis"),
      Effect.option,
    );
  const health = yield* running;
  if (Option.isSome(health)) {
    if (health.value.script === scriptPath) return;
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

  const python =
    environment.T3_BACKGROUND_MODEL_PYTHON ?? (platform === "win32" ? "python" : "python3");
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
      {
        cwd: modelDir,
        stdout: "ignore",
        stderr: "ignore",
      },
    ),
  );

  yield* Effect.logInfo("started local native-precision background model server", {
    pid: handle.pid,
    host: target.host,
    port: target.port,
    modelDir,
  });
}).pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) =>
    Effect.logWarning("auto-starting local background model server failed", { cause }),
  ),
);
