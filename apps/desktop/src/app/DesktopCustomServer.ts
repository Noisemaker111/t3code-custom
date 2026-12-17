import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";

type Selection = DesktopAppSettings.CustomServer;

const ACTIVE_RUNS_PATH = "/api/thread-companion/active-runs";
const ActiveRunsResponse = Schema.Struct({ activeRuns: Schema.Number });
const decodeActiveRunsResponse = Schema.decodeEffect(Schema.fromJsonString(ActiveRunsResponse));

export class DesktopCustomServer extends Context.Service<
  DesktopCustomServer,
  {
    readonly current: () => Selection | undefined;
    readonly reloadPending: () => boolean;
    readonly start: Effect.Effect<void>;
    readonly choose: (directory: string) => Effect.Effect<string | undefined>;
    readonly reloadNow: Effect.Effect<void>;
    readonly restore: Effect.Effect<void>;
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/app/DesktopCustomServer") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;
  const watcher = yield* FiberHandle.make<void>();
  const poller = yield* FiberHandle.make<void>();
  const switches = yield* Semaphore.make(1);
  const listeners = new Set<() => void>();
  let current: Selection | undefined;
  let loadedVersion: string | undefined;
  let pending = false;

  const notify = Effect.sync(() => {
    for (const listener of listeners) listener();
  });
  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const binVersion = Effect.fn("desktop.customServer.binVersion")(
    function* (directory: string) {
      const info = yield* fileSystem.stat(path.join(directory, "bin.mjs"));
      if (info.type !== "File") return undefined;
      return `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`;
    },
    Effect.orElseSucceed(() => undefined),
  );

  // Only an explicit `{ activeRuns: 0 }` counts as idle. A 404, a network
  // error, or a missing config means the server's state is unknown, so the
  // reload defers instead of killing a possibly busy backend.
  const fetchActiveRuns: Effect.Effect<Option.Option<number>> = Effect.gen(function* () {
    const primary = yield* pool.primary;
    const config = Option.getOrUndefined(yield* primary.currentConfig);
    if (config === undefined) return Option.none<number>();
    const token = Option.getOrUndefined(yield* localAuth.getBearerToken.pipe(Effect.option));
    if (token === undefined) return Option.none<number>();
    const url = new URL(ACTIVE_RUNS_PATH, config.httpBaseUrl);
    const request = HttpClientRequest.get(url.href).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
    );
    const response = Option.flatten(
      yield* httpClient.execute(request).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<HttpClientResponse.HttpClientResponse>()),
        Effect.timeoutOption(Duration.seconds(2)),
      ),
    );
    if (Option.isNone(response) || response.value.status !== 200) {
      return Option.none<number>();
    }
    const text = yield* response.value.text.pipe(Effect.option);
    if (Option.isNone(text)) return Option.none<number>();
    const parsed = yield* decodeActiveRunsResponse(text.value).pipe(Effect.option);
    return Option.isNone(parsed) ? Option.none<number>() : Option.some(parsed.value.activeRuns);
  }).pipe(Effect.orElseSucceed(() => Option.none<number>()));

  // Caller must hold the switches permit.
  const restartPrimary = Effect.gen(function* () {
    if (current !== undefined) {
      const version = yield* binVersion(current.directory);
      if (version !== undefined) loadedVersion = version;
    }
    pending = false;
    const backend = yield* pool.primary;
    yield* backend.stop();
    yield* backend.start;
    yield* notify;
  });

  const pollUntilIdle = Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(Duration.seconds(3));
      if (current === undefined) {
        pending = false;
        return;
      }
      const activeRuns = yield* fetchActiveRuns;
      if (Option.contains(activeRuns, 0)) {
        yield* switches.withPermits(1)(restartPrimary);
        return;
      }
    }
  });

  const handleBinChange = Effect.gen(function* () {
    if (current === undefined) return;
    const activeRuns = yield* fetchActiveRuns;
    if (Option.contains(activeRuns, 0)) {
      yield* switches.withPermits(1)(restartPrimary);
      return;
    }
    if (!pending) {
      pending = true;
      yield* notify;
    }
    yield* FiberHandle.run(poller, pollUntilIdle);
  });

  const watchLoop = (directory: string) => {
    // Some builds replace dist itself. Its old watcher follows the old inode,
    // so watch the parent for the directory entry and re-subscribe.
    const replacements = fileSystem
      .watch(path.dirname(directory))
      .pipe(Stream.filter((event) => event.path === path.basename(directory)));
    const changes = fileSystem
      .watch(directory, { recursive: true })
      .pipe(Stream.catch(() => Stream.empty));
    return Stream.make(null).pipe(
      Stream.concat(replacements),
      Stream.switchMap((event) =>
        event === null ? changes : Stream.make(event).pipe(Stream.concat(changes)),
      ),
      Stream.debounce("500 millis"),
      Stream.filterEffect(() =>
        binVersion(directory).pipe(
          Effect.map((version) => {
            if (version === undefined || version === loadedVersion) return false;
            loadedVersion = version;
            return true;
          }),
        ),
      ),
      Stream.runForEach(() => handleBinChange),
      Effect.ignore,
      Effect.andThen(Effect.never),
    );
  };

  // Caller must hold the switches permit.
  const activate = Effect.fn("desktop.customServer.activate")(function* (directory: string) {
    current = { directory };
    loadedVersion = yield* binVersion(directory);
    yield* FiberHandle.clear(poller);
    pending = false;
    yield* FiberHandle.run(watcher, watchLoop(directory));
  });

  const start = Effect.gen(function* () {
    const saved = (yield* settings.get).customServer;
    if (!saved) return;
    if ((yield* binVersion(saved.directory)) === undefined) return;
    yield* activate(saved.directory);
    yield* notify;
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customServer.start"));

  const choose = Effect.fn("desktop.customServer.choose")(function* (directory: string) {
    if (!path.isAbsolute(directory)) {
      return m(msg("Enter the full path to a built server folder containing bin.mjs."));
    }
    const resolved = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => directory));
    if ((yield* binVersion(resolved)) === undefined) {
      return m(msg("Choose a folder containing a built server (bin.mjs)."));
    }
    const saved = yield* settings.setCustomServer({ directory: resolved }).pipe(Effect.isSuccess);
    if (!saved) return m(msg("Could not save the backend preference"));
    yield* activate(resolved);
    yield* notify;
    yield* restartPrimary;
    return undefined;
  }, switches.withPermits(1));

  const reloadNow = Effect.gen(function* () {
    yield* FiberHandle.clear(poller);
    if (current === undefined) {
      const saved = (yield* settings.get).customServer;
      if (saved && (yield* binVersion(saved.directory)) !== undefined) {
        yield* activate(saved.directory);
      }
    }
    pending = false;
    yield* restartPrimary;
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customServer.reloadNow"));

  const restore = Effect.gen(function* () {
    const hadCustom = current !== undefined || (yield* settings.get).customServer !== null;
    current = undefined;
    loadedVersion = undefined;
    pending = false;
    yield* FiberHandle.clear(watcher);
    yield* FiberHandle.clear(poller);
    const saved = yield* settings.setCustomServer(null).pipe(Effect.isSuccess);
    yield* notify;
    if (hadCustom) {
      yield* restartPrimary;
    }
    if (!saved) {
      yield* dialog
        .showMessageBox({
          type: "warning",
          message: m(msg("Could not save the backend preference")),
          buttons: [m(msg("OK"))],
        })
        .pipe(Effect.ignore);
    }
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customServer.restore"));

  return DesktopCustomServer.of({
    current: () => current,
    reloadPending: () => pending,
    start,
    choose,
    reloadNow,
    restore,
    onChange,
  });
});

export const layer = Layer.effect(DesktopCustomServer, make);
