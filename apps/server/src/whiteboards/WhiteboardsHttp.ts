// The whiteboard page's reads and saves.
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { isBoardId, WhiteboardStore } from "./WhiteboardStore.ts";

const Save = Schema.Struct({
  title: Schema.String,
  elements: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  revision: Schema.NullOr(Schema.String),
});

const store = Effect.map(ServerConfig.ServerConfig, ({ baseDir }) => new WhiteboardStore(baseDir));
const json = (value: unknown, status = 200) =>
  HttpServerResponse.text(JSON.stringify(value), {
    status,
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });
const refused = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
};

const layerList = HttpRouter.add(
  "GET",
  "/api/whiteboards",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const boards = yield* store;
    return json({ boards: yield* Effect.sync(() => boards.list()) });
  }).pipe(Effect.catchTags(refused)),
);

const layerRead = HttpRouter.add(
  "GET",
  "/api/whiteboards/:id",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const boards = yield* store;
    const { id = "" } = yield* HttpRouter.params;
    const board = yield* Effect.sync(() => boards.read(id));
    return board ? json(board) : HttpServerResponse.empty({ status: 404 });
  }).pipe(Effect.catchTags(refused)),
);

/** 409 with the newer board when the edit started from an older copy. */
const layerSave = HttpRouter.add(
  "PUT",
  "/api/whiteboards/:id",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const boards = yield* store;
    const { id = "" } = yield* HttpRouter.params;
    const edit = yield* HttpServerRequest.schemaBodyJson(Save);
    if (!isBoardId(id)) return HttpServerResponse.empty({ status: 400 });
    const saved = yield* Effect.sync(() => boards.save(id, edit));
    return saved ? json(saved) : json(boards.read(id), 409);
  }).pipe(
    Effect.catchTags({
      ...refused,
      HttpServerError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      SchemaError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
    }),
  ),
);

export const layer = Layer.mergeAll(layerList, layerRead, layerSave);
