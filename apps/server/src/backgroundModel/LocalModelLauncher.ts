/**
 * Auto-starts the local native-precision background model server on 127.0.0.1:8088 when T3 runs
 * with the default local endpoint and the trained models exist under ~/.local/share/t3-background-model.
 * Never touches external endpoints and never leaves orphan child processes on shutdown.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSettings from "../serverSettings.ts";

const parseLocalPort = (
  endpoint: string,
): { readonly host: string; readonly port: number } | null => {
  try {
    const url = new URL(endpoint);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    return Number.isInteger(port) && port > 0 && port < 65536
      ? { host: "127.0.0.1", port }
      : null;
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
    environment.T3_BACKGROUND_MODEL_DIR ?? path.join(home, ".local", "share", "t3-background-model");
  const scriptPath = path.join(modelDir, "server.py");
  const recallModel = path.join(modelDir, "bi_encoder", "model.onnx");

  const installed = yield* Effect.all([
    fileSystem.exists(scriptPath),
    fileSystem.exists(recallModel),
  ]).pipe(Effect.map(([hasScript, hasModel]) => hasScript && hasModel));
  if (!installed) return;

  const healthy = yield* http
    .execute(HttpClientRequest.get(`http://${target.host}:${target.port}/health`))
    .pipe(
      Effect.map((response) => response.status === 200),
      Effect.timeout("500 millis"),
      Effect.orElseSucceed(() => false),
    );
  if (healthy) return;

  const python =
    environment.T3_BACKGROUND_MODEL_PYTHON ?? (platform === "win32" ? "python" : "python3");
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      python,
      [
        scriptPath,
        "--host",
        target.host,
        "--port",
        String(target.port),
        "--model-dir",
        modelDir,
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
