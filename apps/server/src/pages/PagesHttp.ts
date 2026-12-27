// The data behind Token Control, Telemetry & Analytics and the new-thread dashboard, all from this
// server's own store, provider readings, usage scan and telemetry files.
import { AuthOrchestrationReadScope, UsageDay } from "@t3tools/contracts";
import type { HomeSection, TokenSection, UsageHistory } from "@t3tools/shared/pageSections";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import { planLimits } from "./planLimits.ts";
import { Revisions } from "./revisions.ts";
import { readStore, type StoreAnswer } from "./storeReader.ts";
import { readTelemetry, readWeb } from "./telemetryFiles.ts";
import { usageHistory } from "./usageHistory.ts";

const DAY = 86_400_000;
/** Pages ask once a minute; several of them open at once share one reading. */
const FRESH_MS = 45_000;
const HISTORY_DAYS = 30;
const DASHBOARD_DAYS = 3;
const RANGES = new Set([1, 3, 7, 14, 30]);

const revisions = new Revisions();
const readings = new Map<string, { readonly at: number; readonly answer: Promise<StoreAnswer> }>();

function storeAt(
  now: number,
  dbPath: string,
  days: number,
  usage: UsageHistory["byModel"],
  threads: boolean,
): Promise<StoreAnswer> {
  const key = `${dbPath} ${days} ${threads}`;
  const known = readings.get(key);
  if (known && now - known.at < FRESH_MS) return known.answer;
  const answer = readStore({ dbPath, days, usage, now, threads });
  readings.set(key, { at: now, answer });
  answer.catch(() => readings.delete(key));
  return answer;
}

const store = (dbPath: string, days: number, usage: UsageHistory["byModel"], threads: boolean) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => Effect.promise(() => storeAt(now, dbPath, days, usage, threads))),
  );

const limits = Effect.gen(function* () {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const sources = yield* (yield* UsageLimitSources.UsageLimitSources).current;
  return planLimits(providers, sources);
});

const history = Effect.fn("pages.history")(function* (range: number, timeZone: string) {
  const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  // Noon, so a clock change never names a day twice or skips one.
  const today = Date.parse(`${dayOf.format(yield* Clock.currentTimeMillis)}T12:00:00Z`);
  const days = Array.from({ length: HISTORY_DAYS }, (_, i) =>
    DateTime.formatIsoDateUtc(DateTime.makeUnsafe(today - (HISTORY_DAYS - 1 - i) * DAY)),
  );
  const usage = yield* UsageService.UsageService;
  return yield* usage
    .readSummary({
      sinceDay: UsageDay.make(days[0]!),
      untilDay: UsageDay.make(days.at(-1)!),
      timeZone,
      maxStaleMs: 5 * 60_000,
    })
    .pipe(
      Effect.map((summary) => usageHistory(summary, days, range)),
      Effect.catchTags({
        UsageReadError: (error) =>
          Effect.succeed<UsageHistory>({
            byDay: [],
            byModel: [],
            providers: [],
            problem: error.message,
          }),
      }),
    );
});

const tokens = Effect.fn("pages.tokens")(function* (days: number, timeZone: string) {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const used = yield* history(days, timeZone);
  const { work } = yield* store(dbPath, days, used.byModel, false);
  return { limits: yield* limits, history: used, work } satisfies TokenSection;
});

const home = Effect.fn("pages.home")(function* (timeZone: string) {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const [used, { work, threads }] = yield* Effect.all(
    [history(DASHBOARD_DAYS, timeZone), store(dbPath, DASHBOARD_DAYS, [], true)],
    { concurrency: 2 },
  );
  return {
    limits: yield* limits,
    history: { byDay: used.byDay, problem: used.problem },
    work: {
      totals: work.totals,
      threadsScanned: work.threadsScanned,
      retryWasteMs: work.retryWasteMs,
      timeline: work.timeline,
      stages: work.stages,
      leads: work.leads,
      repeatedLoops: work.repeatedLoops,
      projects: work.projects,
    },
    threads,
    web: yield* Effect.sync(readWeb),
  } satisfies HomeSection;
});

function timeZoneOf(asked: string | null): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: asked ?? "UTC" }).resolvedOptions()
      .timeZone;
  } catch {
    return "UTC";
  }
}

export const layer = HttpRouter.add(
  "GET",
  "/api/pages/*",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { pathname, searchParams: q } = new URL(request.url, "http://t3");
    const zone = timeZoneOf(q.get("zone"));
    const days = Number(q.get("days"));
    const project = q.get("project");

    let section: unknown = null;
    if (pathname === "/api/pages/home") section = yield* home(zone);
    else if (pathname === "/api/pages/tokens" && RANGES.has(days))
      section = yield* tokens(days, zone);
    else if (pathname === "/api/pages/telemetry")
      section = yield* Effect.sync(() => readTelemetry(project));
    if (!section) return HttpServerResponse.empty({ status: 404 });

    const key = `${pathname} ${zone} ${days} ${project ?? ""}`;
    const body = revisions.answer(key, section, q.get("have"));
    const headers = { "cache-control": "no-store" };
    return body === null
      ? HttpServerResponse.empty({ status: 204, headers })
      : HttpServerResponse.text(body, { contentType: "application/json", headers });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);
