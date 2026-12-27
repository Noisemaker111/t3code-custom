// The sidebar's Upgrade T3 button: GET says how it stands, POST starts it.
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRespondable, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { SelfUpgrade } from "./selfUpgrade.ts";

const upgrade = Effect.map(ServerConfig.ServerConfig, ({ baseDir }) => new SelfUpgrade(baseDir));

const answer = (from: SelfUpgrade, status: number) =>
  Effect.promise(() => from.status()).pipe(
    Effect.map((body) =>
      HttpServerResponse.text(JSON.stringify(body), {
        status,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
      }),
    ),
  );

const refused = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
};

const layerStatus = HttpRouter.add(
  "GET",
  "/api/t3/upgrade",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    return yield* answer(yield* upgrade, 200);
  }).pipe(Effect.catchTags(refused)),
);

/** 409 when one is already running. */
const layerStart = HttpRouter.add(
  "POST",
  "/api/t3/upgrade",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const from = yield* upgrade;
    const started = yield* Effect.promise(() => from.start());
    return yield* answer(from, started ? 202 : 409);
  }).pipe(Effect.catchTags(refused)),
);

export const layer = Layer.mergeAll(layerStatus, layerStart);
