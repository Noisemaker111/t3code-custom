import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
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
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { CustomServerMigration } from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";

type Selection = DesktopAppSettings.CustomServer;

const ACTIVE_RUNS_PATH = "/api/thread-companion/active-runs";
const DRAIN_FOR_UPDATE_PATH = "/api/thread-companion/drain-for-update";
const DEFAULT_UPDATE_GRACE_SECONDS = 90;
const ServerUpdateStatus = Schema.Struct({
  activeRuns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  humanRunStreaming: Schema.optionalKey(Schema.Boolean),
});
const decodeUpdateStatus = Schema.decodeEffect(Schema.fromJsonString(ServerUpdateStatus));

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
  const migration = yield* CustomServerMigration;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;
  const graceMillis =
    (yield* Config.Int("T3CODE_CUSTOM_SERVER_UPDATE_GRACE_SECONDS").pipe(
      Effect.filterOrElse(
        (seconds) => seconds > 0,
        () => Effect.succeed(DEFAULT_UPDATE_GRACE_SECONDS),
      ),
      Effect.orElseSucceed(() => DEFAULT_UPDATE_GRACE_SECONDS),
    )) * 1000;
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

  const fetchUpdateStatus = Effect.gen(function* () {
    const primary = yield* pool.primary;
    const config = Option.getOrUndefined(yield* primary.currentConfig);
    if (config === undefined) return Option.none<typeof ServerUpdateStatus.Type>();
    const token = yield* localAuth.getBearerToken;
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      httpClient.execute(HttpClientRequest.setHeader(request, "Authorization", `Bearer ${token}`));
    let response = yield* send(
      HttpClientRequest.post(new URL(DRAIN_FOR_UPDATE_PATH, config.httpBaseUrl).href),
    );
    if (response.status === 404 || response.status === 405) {
      response = yield* send(
        HttpClientRequest.get(new URL(ACTIVE_RUNS_PATH, config.httpBaseUrl).href),
      );
    }
    if (response.status !== 200) return Option.none<typeof ServerUpdateStatus.Type>();
    return yield* response.text.pipe(Effect.flatMap(decodeUpdateStatus), Effect.asSome);
  }).pipe(
    Effect.orElseSucceed(() => Option.none<typeof ServerUpdateStatus.Type>()),
    Effect.timeoutOption(Duration.seconds(2)),
    Effect.map(Option.flatten),
  );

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

  const hasRunningCustomPrimary = Effect.fn("desktop.customServer.hasRunningCustomPrimary")(
    function* (directory: string) {
      const backend = yield* pool.primary;
      const config = Option.getOrUndefined(yield* backend.currentConfig);
      return (
        config?.entryPath === path.join(directory, "bin.mjs") &&
        (yield* backend.snapshot).desiredRunning
      );
    },
  );

  // Caller must hold the switches permit. A rebuild may have removed dist during the grace window.
  const swapIfAvailable = Effect.fn("desktop.customServer.swapIfAvailable")(function* (
    directory: string,
  ) {
    if (
      current?.directory === directory &&
      (yield* hasRunningCustomPrimary(directory)) &&
      (yield* binVersion(directory)) !== undefined
    ) {
      yield* restartPrimary;
    } else if (pending) {
      pending = false;
      yield* notify;
    }
  });

  const waitForSwap = Effect.fn("desktop.customServer.waitForSwap")(function* (
    directory: string,
    deadline: number,
    initial: Option.Option<typeof ServerUpdateStatus.Type>,
  ) {
    let latest = initial;
    const idle = yield* Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(Duration.seconds(3));
        const status = yield* fetchUpdateStatus;
        if (Option.isSome(status)) latest = status;
        if (Option.exists(status, (value) => value.activeRuns === 0)) return;
      }
    }).pipe(
      Effect.timeoutOption(
        Duration.millis(Math.max(0, deadline - (yield* Clock.currentTimeMillis))),
      ),
    );
    yield* switches.withPermits(1)(
      Effect.gen(function* () {
        if (Option.isNone(idle)) {
          yield* Effect.logWarning("Custom server update grace period ended", {
            activeRuns: Option.getOrUndefined(latest)?.activeRuns,
            humanRunStreaming: Option.getOrUndefined(latest)?.humanRunStreaming,
          });
        }
        yield* swapIfAvailable(directory);
      }),
    );
  });

  const handleBinChange = Effect.fn("desktop.customServer.handleBinChange")(function* (
    directory: string,
  ) {
    if (pending || current?.directory !== directory) return;
    const version = yield* binVersion(directory);
    if (version === undefined || version === loadedVersion) return;
    if (!(yield* hasRunningCustomPrimary(directory))) return;
    const deadline = (yield* Clock.currentTimeMillis) + graceMillis;
    const status = yield* fetchUpdateStatus;
    if (Option.exists(status, (value) => value.activeRuns === 0)) {
      yield* swapIfAvailable(directory);
      return;
    }
    pending = true;
    yield* notify;
    yield* FiberHandle.run(poller, waitForSwap(directory, deadline, status));
  }, switches.withPermits(1));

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
      Stream.runForEach(() => handleBinChange(directory)),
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
    yield* migration.run;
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
