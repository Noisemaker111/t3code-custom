// Jon's pages read a data service on this machine. A browser here asks it directly; a
// phone cannot, so this passes its reads through the T3 server it is already signed in to.
import { AuthOrchestrationReadScope, isJonLabEnabled } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  HttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import { authenticateRawRouteWithScope } from "./http.ts";
import * as ServerSettings from "./serverSettings.ts";

export const HUB_PROXY_PREFIX = "/api/hub";
const HUB_ORIGIN = "http://127.0.0.1:3775";
/** Reads only, and only what Jon's pages show: nothing here can start, stop or change anything. */
const READABLE =
  /^\/api\/(page\/(tokens|compute|design|home)|telemetry\/[a-z-]+|analytics\/[a-z]+|projects\/audit|bootstrap)(\?[\w=&%+.*-]*)?$/;

export const hubTarget = (url: string): string | null => {
  if (!url.startsWith(`${HUB_PROXY_PREFIX}/`)) return null;
  const rest = url.slice(HUB_PROXY_PREFIX.length);
  return READABLE.test(rest) ? `${HUB_ORIGIN}${rest}` : null;
};

export const layerHubProxyRoute = HttpRouter.add(
  "GET",
  `${HUB_PROXY_PREFIX}/*`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const target = hubTarget(request.url);
    if (!target || !isJonLabEnabled(settings.jonLabsEnabled, "hub-remote-pages")) {
      return HttpServerResponse.empty({ status: 404 });
    }
    const client = yield* HttpClient.HttpClient;
    const match = request.headers["if-none-match"];
    const response = yield* client.get(target, {
      headers: match ? { "if-none-match": match } : {},
    });
    const etag = response.headers["etag"];
    const headers = {
      "cache-control": response.headers["cache-control"] ?? "no-store",
      ...(etag ? { etag } : {}),
    };
    // "Unchanged", as a tag match or as the page's revision check. The fetch client has already
    // undone the hub's gzip, and this server compresses again for the client that asked.
    if (response.status === 304 || response.status === 204) {
      return HttpServerResponse.empty({ status: response.status, headers });
    }
    return HttpServerResponse.text(yield* response.text, {
      status: response.status,
      headers,
      contentType: response.headers["content-type"] ?? "application/json",
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      // The data service is not running on this machine.
      HttpClientError: () => Effect.succeed(HttpServerResponse.empty({ status: 502 })),
    }),
  ),
);
