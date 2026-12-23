import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ScrollJumpLog from "./ScrollJumpLog.ts";

function sampleJumpEvent(
  overrides: Partial<ScrollJumpLog.ScrollJumpEventRecord> = {},
): ScrollJumpLog.ScrollJumpEventRecord {
  return {
    timestamp: "2026-12-23T17:30:00.000Z",
    threadId: "environment-local:thread-hq",
    platform: "pwa-standalone",
    viewport: {
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 500,
      visualViewportScale: 1,
      visualViewportOffsetTop: 344,
    },
    before: {
      scrollTop: 12000,
      scrollHeight: 14000,
      clientHeight: 780,
      distanceFromBottom: 1220,
    },
    after: {
      scrollTop: 12312,
      scrollHeight: 14312,
      clientHeight: 780,
      distanceFromBottom: 1220,
    },
    scrollDeltaPx: 312,
    anchor: {
      id: "entry-msg-46",
      index: 46,
      beforeTop: 20,
      afterTop: -292,
      anchorDeltaPx: -312,
      uncompensatedDocShiftPx: 0,
    },
    state: {
      followMode: false,
      isGenerating: true,
      activeRunId: "run-123",
      lastUserInput: {
        kind: "wheel",
        msAgo: 18,
        deltaPx: -120,
      },
    },
    recentCauses: [
      {
        tsMs: 1234.5,
        agoMs: 4,
        kind: "legend-scroll-adjust",
        detail: "mvcp data adjust",
        deltaPx: 312,
        source: "data",
        anchorId: "entry-msg-50",
      },
    ],
    why: "mvcp scrollAdjust +312px (source=data, target=entry-msg-50) while streaming; anchor entry-msg-46 shifted -312px",
    ...overrides,
  };
}

const layerScrollJumpAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "http-scroll-jumps-test-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

describe("ScrollJumpLog & POST /api/observability/v1/scroll-jumps", () => {
  it.layer(NodeServices.layer)("writes NDJSON lines and rotates when exceeding maxBytes", (it) => {
    it.effect("appends valid JSONL and rotates into scroll-jumps.1.ndjson", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scroll-jump-log-" });
        const log = yield* ScrollJumpLog.make({ logsDir, maxBytes: 900 });

        yield* log.record([sampleJumpEvent({ why: "jump-1" })]);
        const firstRaw = yield* fs.readFileString(log.filePath);
        const firstLines = firstRaw.trim().split("\n");
        expect(firstLines).toHaveLength(1);
        const parsedFirst = JSON.parse(firstLines[0]!) as Record<string, unknown>;
        expect(parsedFirst.why).toBe("jump-1");
        expect(typeof parsedFirst.receivedAt).toBe("string");

        // Second write exceeds maxBytes -> rotates previous file into scroll-jumps.1.ndjson.
        yield* log.record([sampleJumpEvent({ why: "jump-2" })]);
        const rotatedPath = path.join(logsDir, ScrollJumpLog.SCROLL_JUMPS_ROTATED_FILENAME);
        expect(yield* fs.exists(rotatedPath)).toBe(true);
        const rotatedParsed = JSON.parse((yield* fs.readFileString(rotatedPath)).trim()) as Record<
          string,
          unknown
        >;
        const currentParsed = JSON.parse((yield* fs.readFileString(log.filePath)).trim()) as Record<
          string,
          unknown
        >;
        expect(rotatedParsed.why).toBe("jump-1");
        expect(currentParsed.why).toBe("jump-2");
      }),
    );
  });

  it.layer(layerScrollJumpAuth)(
    "HTTP route authenticates, validates, and persists to logsDir",
    (it) => {
      it.effect("accepts valid batch with 204 and rejects invalid JSON with 400", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const config = yield* ServerConfig.ServerConfig;
          const session = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
          const scrollLog = yield* ScrollJumpLog.make({ logsDir: config.logsDir });

          const routeDeps = Layer.mergeAll(
            ServerConfig.layer(config),
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
            Layer.succeed(ScrollJumpLog.ScrollJumpLog, scrollLog),
          );
          const services = yield* Layer.build(
            HttpRouter.serve(ServerHttp.layerScrollJumpsRoute, {
              disableListenLog: true,
              disableLogger: true,
            }).pipe(Layer.provide(routeDeps), Layer.provideMerge(NodeHttpServer.layerTest)),
          );
          const client = Context.get(services, HttpClient.HttpClient);

          const ok = yield* client.execute(
            HttpClientRequest.post("/api/observability/v1/scroll-jumps", {
              headers: {
                authorization: `Bearer ${session.token}`,
                "content-type": "application/json",
              },
              body: HttpBody.text(
                JSON.stringify({ events: [sampleJumpEvent()] }),
                "application/json",
              ),
            }),
          );
          expect(ok.status).toBe(204);

          const bad = yield* client.execute(
            HttpClientRequest.post("/api/observability/v1/scroll-jumps", {
              headers: {
                authorization: `Bearer ${session.token}`,
                "content-type": "application/json",
              },
              body: HttpBody.text(JSON.stringify({ events: [{ bad: true }] }), "application/json"),
            }),
          );
          expect(bad.status).toBe(400);

          const persisted = (yield* fs.readFileString(scrollLog.filePath)).trim().split("\n");
          expect(persisted).toHaveLength(1);
          const line = JSON.parse(persisted[0]!) as Record<string, unknown>;
          expect(line.threadId).toBe("environment-local:thread-hq");
          expect(line.why).toContain("mvcp scrollAdjust +312px");
        }),
      );
    },
  );
});
