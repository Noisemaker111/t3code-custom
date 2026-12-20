import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopCustomServer from "./DesktopCustomServer.ts";

const unused = Effect.die("unused");

const setup = (input?: {
  readonly activeRuns?: number;
  readonly status?: number;
  readonly legacyStatus?: number;
  readonly savedDirectory?: string;
  readonly savedFrontend?: boolean;
}) =>
  Effect.gen(function* () {
    const realFs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-custom-server-" });
    const dist = path.join(root, "apps", "server", "dist");
    const frontend = path.join(root, "apps", "web", "dist");
    const missing = path.join(root, "missing");
    yield* realFs.makeDirectory(dist, { recursive: true });
    yield* realFs.makeDirectory(missing, { recursive: true });
    yield* realFs.makeDirectory(frontend, { recursive: true });
    const binPath = path.join(dist, "bin.mjs");
    yield* realFs.writeFileString(binPath, "export {} // v1");

    const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const restarted = yield* Queue.unbounded<void>();
    const starts = yield* Ref.make(0);
    const stops = yield* Ref.make(0);
    const activeRuns = yield* Ref.make(input?.activeRuns ?? 0);
    const status = yield* Ref.make(input?.status ?? 200);
    const requests = yield* Ref.make<readonly string[]>([]);

    const backend = {
      id: "primary",
      label: Effect.succeed("Local"),
      start: Ref.update(starts, (n) => n + 1).pipe(
        Effect.andThen(Queue.offer(restarted, undefined)),
        Effect.asVoid,
      ),
      stop: () => Ref.update(stops, (n) => n + 1).pipe(Effect.asVoid),
      currentConfig: Effect.succeedSome({
        entryPath: binPath,
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
      }),
      snapshot: Effect.succeed({
        desiredRunning: true,
        ready: true,
        activePid: Option.none(),
        restartAttempt: 0,
        restartScheduled: false,
      }),
      waitForReady: () => Effect.succeed(true),
    } as unknown as DesktopBackendPool.DesktopBackendInstance;

    const layer = DesktopCustomServer.layer.pipe(
      Layer.provideMerge(DesktopBackendConfiguration.layerCustomServerMigration),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, {
            ...realFs,
            watch: (watched, options) =>
              options?.recursive ? Stream.fromQueue(events) : Stream.never,
          }),
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            customServer:
              input?.savedDirectory === undefined ? null : { directory: input.savedDirectory },
            customFrontend: input?.savedFrontend ? { directory: frontend } : null,
          }),
          Layer.succeed(ElectronDialog.ElectronDialog, {
            pickFolder: () => unused,
            pickFiles: () => unused,
            showMessageBox: () => unused,
            showMessageBoxSync: () => unused,
            showErrorBox: () => unused,
          }),
          Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
            primary: Effect.succeed(backend),
            list: Effect.succeed([backend]),
            get: () => Effect.succeedSome(backend),
            register: () => unused,
            unregister: () => unused,
          } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
          Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
            getBearerToken: Effect.succeed("test-bearer-token"),
          } satisfies DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"]),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.gen(function* () {
                const requestPath = new URL(request.url).pathname;
                yield* Ref.update(requests, (calls) => [
                  ...calls,
                  `${request.method} ${requestPath}`,
                ]);
                const runs = yield* Ref.get(activeRuns);
                const code =
                  requestPath === "/api/thread-companion/active-runs" &&
                  input?.legacyStatus !== undefined
                    ? input.legacyStatus
                    : yield* Ref.get(status);
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ activeRuns: runs, humanRunStreaming: false }), {
                    status: code,
                  }),
                );
              }),
            ),
          ),
        ),
      ),
    );

    // The debounce and the idle poll sleep on the clock; announcing each sleep
    // lets a test advance exactly the sleep it is waiting on.
    const testClock = yield* TestClock.testClockWith(Effect.succeed);
    const timers = yield* Queue.unbounded<void>();
    const clock: Clock.Clock = {
      ...testClock,
      sleep: (duration) =>
        [500, 1_000].includes(Duration.toMillis(duration))
          ? Queue.offer(timers, undefined).pipe(Effect.andThen(testClock.sleep(duration)))
          : testClock.sleep(duration),
    };

    return {
      binPath,
      clock,
      dist,
      events,
      layer,
      missing,
      restarted,
      starts,
      stops,
      testClock,
      timers,
      activeRuns,
      status,
      requests,
      realFs,
    };
  });

type Harness = Effect.Success<ReturnType<typeof setup>>;

const withServer = <A, E, R>(
  harness: Harness,
  effect: Effect.Effect<
    A,
    E,
    R | DesktopCustomServer.DesktopCustomServer | DesktopAppSettings.DesktopAppSettings
  >,
) => effect.pipe(Effect.provide(harness.layer), Effect.provideService(Clock.Clock, harness.clock));

const rebuild = (harness: Harness, content = "export {} // v222222") =>
  Effect.gen(function* () {
    yield* harness.realFs.writeFileString(harness.binPath, content);
    yield* Queue.offer(harness.events, { _tag: "Update", path: harness.binPath });
    yield* Queue.take(harness.timers);
    yield* harness.testClock.adjust("500 millis");
  });

describe("DesktopCustomServer", () => {
  it.effect("automatically reloads when bin.mjs changes and the server is idle", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ activeRuns: 0 });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          assert.strictEqual(yield* server.choose(harness.dist), undefined);
          assert.strictEqual(yield* Ref.get(harness.starts), 1);
          yield* Queue.clear(harness.restarted);

          yield* rebuild(harness);
          yield* Queue.take(harness.restarted);

          assert.strictEqual(yield* Ref.get(harness.starts), 2);
          assert.strictEqual(yield* Ref.get(harness.stops), 2);
          assert.isFalse(server.reloadPending());
          assert.deepEqual(yield* Ref.get(harness.requests), [
            "POST /api/thread-companion/drain-for-update",
          ]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("defers the reload while runs are active, then reloads once idle", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ activeRuns: 2 });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          assert.strictEqual(yield* server.choose(harness.dist), undefined);
          yield* Queue.clear(harness.restarted);

          yield* rebuild(harness);
          // The idle poll's sleep starting means the busy check has completed.
          yield* Queue.take(harness.timers);

          assert.isTrue(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.starts), 1);

          yield* Ref.set(harness.activeRuns, 0);
          yield* harness.testClock.adjust("3 seconds");
          yield* Queue.take(harness.restarted);

          assert.isFalse(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.starts), 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "defers when both status endpoints are unavailable, then reloads when the server answers idle",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup({ activeRuns: 0, status: 404 });
        yield* withServer(
          harness,
          Effect.gen(function* () {
            const server = yield* DesktopCustomServer.DesktopCustomServer;
            assert.strictEqual(yield* server.choose(harness.dist), undefined);
            yield* Queue.clear(harness.restarted);

            yield* rebuild(harness);
            yield* Queue.take(harness.timers);

            assert.isTrue(server.reloadPending());
            assert.strictEqual(yield* Ref.get(harness.starts), 1);

            yield* Ref.set(harness.status, 200);
            yield* harness.testClock.adjust("3 seconds");
            yield* Queue.take(harness.restarted);

            assert.isFalse(server.reloadPending());
            assert.strictEqual(yield* Ref.get(harness.starts), 2);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to the active-run count on an older backend", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ status: 404, legacyStatus: 200 });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          yield* server.choose(harness.dist);
          yield* Queue.clear(harness.restarted);
          yield* rebuild(harness);
          yield* Queue.take(harness.restarted);
          assert.deepEqual(yield* Ref.get(harness.requests), [
            "POST /api/thread-companion/drain-for-update",
            "GET /api/thread-companion/active-runs",
          ]);
          assert.isFalse(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.starts), 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps active runs through repeated builds, timeouts and the old forced deadline", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ activeRuns: 2 });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          yield* server.choose(harness.dist);
          yield* Queue.clear(harness.restarted);
          yield* rebuild(harness);
          yield* Queue.take(harness.timers);
          yield* harness.testClock.adjust("87 seconds");
          assert.isTrue(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.starts), 1);
          yield* Queue.clear(harness.timers);
          yield* rebuild(harness, "export {} // a second rebuild during the wait");

          yield* harness.testClock.adjust("5 seconds");
          assert.strictEqual(yield* Ref.get(harness.starts), 1);
          yield* Ref.set(harness.status, 503);
          yield* Ref.set(harness.activeRuns, 0);
          yield* harness.testClock.adjust("2 seconds");
          assert.isTrue(server.reloadPending());
          yield* Ref.set(harness.status, 200);
          yield* harness.testClock.adjust("1 second");
          yield* Queue.take(harness.restarted);
          assert.isFalse(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.starts), 2);
          assert.strictEqual(yield* Ref.get(harness.stops), 2);
          assert.strictEqual(yield* Ref.get(harness.activeRuns), 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("persists and watches the sibling server discovered from the saved frontend", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ savedFrontend: true });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* server.start;
          assert.deepEqual(server.current(), { directory: harness.dist });
          assert.deepEqual((yield* settings.get).customServer, { directory: harness.dist });
          assert.strictEqual(yield* Ref.get(harness.starts), 0);

          yield* rebuild(harness);
          yield* Queue.take(harness.restarted);
          assert.strictEqual(yield* Ref.get(harness.starts), 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("queues one manual restart until the active chats finish", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ activeRuns: 5 });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          assert.strictEqual(yield* server.choose(harness.dist), undefined);
          assert.strictEqual(yield* Ref.get(harness.starts), 1);

          yield* Queue.clear(harness.restarted);
          yield* server.reloadNow;
          yield* server.reloadNow;
          yield* Queue.take(harness.timers);
          assert.isTrue(server.reloadPending());
          assert.strictEqual(yield* Ref.get(harness.stops), 1);
          yield* Ref.set(harness.activeRuns, 0);
          yield* harness.testClock.adjust("1 second");
          yield* Queue.take(harness.restarted);

          assert.strictEqual(yield* Ref.get(harness.starts), 2);
          assert.strictEqual(yield* Ref.get(harness.stops), 2);
          assert.isFalse(server.reloadPending());
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back cleanly when the saved or chosen server has no bin.mjs", () =>
    Effect.gen(function* () {
      const savedHarness = yield* setup({});
      const harness = yield* setup({ savedDirectory: savedHarness.missing });
      yield* withServer(
        harness,
        Effect.gen(function* () {
          const server = yield* DesktopCustomServer.DesktopCustomServer;
          yield* server.start;
          assert.isUndefined(server.current());

          const error = yield* server.choose(harness.missing);
          assert.isString(error);
          assert.isUndefined(server.current());
          assert.strictEqual(yield* Ref.get(harness.starts), 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
