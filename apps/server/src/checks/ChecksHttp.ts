// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- keeps one plain store shared with `node scripts/checks.ts`.
// The Checks page's reads: the list, one run with its parts, and a part's log. The first read starts
// the collector; from then on this server keeps it going, so no run is lost when GitHub drops it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { CheckStore, collect, readNow } from "./CheckStore.ts";

const DAY = 86_400_000;
const EVERY_MS = 10 * 60_000;
/** Opening the page asks GitHub again unless it was asked this recently. */
const FRESH_MS = 60_000;

let store: CheckStore | null = null;
let running = false;
let askedAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const fileFor = (baseDir: string) =>
  process.env["T3_CHECKS_DB"] ?? NodePath.join(baseDir, "checks", "checks.sqlite");

const open = (baseDir: string): CheckStore => (store ??= new CheckStore(fileFor(baseDir)));

function keepCollecting(from: CheckStore): void {
  if (running || Date.now() - askedAt < FRESH_MS) return;
  running = true;
  askedAt = Date.now();
  clearTimeout(timer);
  void collect(from)
    .catch((error: unknown) => {
      from.setMark("last", JSON.stringify({ at: askedAt, problems: [String(error)] }));
    })
    .finally(() => {
      running = false;
      timer = setTimeout(() => keepCollecting(from), EVERY_MS);
      timer.unref();
    });
}

const list = (from: CheckStore, q: URLSearchParams) => {
  const days = Number(q.get("days")) || 0;
  const sinceMs = days ? Date.now() - days * DAY : undefined;
  return {
    ...from.list({
      repo: q.get("repo") ?? undefined,
      check: q.get("check") ?? undefined,
      state: q.get("state") ?? undefined,
      text: q.get("text")?.trim(),
      longest: q.get("sort") === "longest",
      limit: Math.min(1000, Number(q.get("limit")) || 100),
      sinceMs,
    }),
    checks: from.checks(sinceMs ?? 0),
    size: from.size(),
    collecting: running,
    last: JSON.parse(from.mark("last") ?? "null") as unknown,
  };
};

/** The answer as JSON text, or null for something not kept. */
async function answer(from: CheckStore, path: string, q: URLSearchParams): Promise<string | null> {
  if (path === "/api/checks/list") {
    keepCollecting(from);
    return JSON.stringify(list(from, q));
  }
  const id = q.get("id") ?? "";
  let run = from.find(id);
  if (!run) return null;
  if (path === "/api/checks/run") {
    if (run.detail === "waiting" && run.state !== "running") {
      // Without GitHub the run still shows, just without its parts.
      await readNow(from, run).catch(() => undefined);
      run = from.find(id) ?? run;
    }
    const around = from.list({ repo: run.repo, check: run.check, limit: 60 }).runs;
    return JSON.stringify({ run, around });
  }
  return path === "/api/checks/log"
    ? JSON.stringify({ text: from.log(run, q.get("part") ?? undefined) })
    : null;
}

const layerRoute = HttpRouter.add(
  "GET",
  "/api/checks/*",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const url = new URL(request.url, "http://t3");
    const body = yield* Effect.promise(() => answer(open(baseDir), url.pathname, url.searchParams));
    return body === null
      ? HttpServerResponse.empty({ status: 404 })
      : HttpServerResponse.text(body, {
          contentType: "application/json",
          headers: { "cache-control": "no-store" },
        });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

/** The store for T3's own tools: the same one, kept fresh the same way. */
export const openChecks = (baseDir: string): CheckStore => {
  const from = open(baseDir);
  keepCollecting(from);
  return from;
};

/** A server whose page was opened before goes on collecting after a restart. */
const layerCollector = Layer.effectDiscard(
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    yield* Effect.sync(() => {
      if (NodeFS.existsSync(fileFor(baseDir))) keepCollecting(open(baseDir));
    });
  }),
);

export const layer = Layer.mergeAll(layerRoute, layerCollector);
