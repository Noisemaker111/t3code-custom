import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  isJonLabEnabled,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import { authenticateRawRouteWithScope } from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  fetchNextMoveFromEttin,
  postNextMoveFeedbackToEttin,
  postNextMoveMessageToEttin,
} from "./NextMoveService.ts";
import {
  askQuickAnswer,
  dismissQuickAnswer,
  listQuickAnswers,
  markQuickAnswerPromoted,
  routePromptWithContext,
} from "./QuickAnswerService.ts";
import {
  listOpenThreadAsks,
  recordHumanAsks,
  updateThreadAskStatus,
  type ThreadAskStatus,
} from "./ThreadAsksStore.ts";

const NO_STORE = { "cache-control": "no-store" };
const MAX_BODY_BYTES = 256 * 1024;

const jsonOk = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const badRequest = (error: string) => jsonOk({ error }, 400);

function getQueryParam(url: string, key: string): string | null {
  const query = url.split("?", 2)[1] ?? "";
  const val = new URLSearchParams(query).get(key)?.trim() ?? "";
  return val.length > 0 ? val : null;
}

const readBodyRecord = (request: HttpServerRequest.HttpServerRequest) =>
  request.json.pipe(
    Effect.map((v) =>
      typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null,
    ),
    Effect.orElseSucceed(() => null),
  );

const withAuthAndLimit = <E, R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    } as never),
    HttpMiddleware.decompression({ maxDecompressedSize: MAX_BODY_BYTES }),
  );

const getAsksRoute = HttpRouter.add(
  "GET",
  "/api/thread-companion/asks",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const threadId = getQueryParam(request.url, "threadId");
      if (!threadId) return badRequest("threadId is required");
      const sql = yield* SqlClient.SqlClient;
      const asks = yield* listOpenThreadAsks(sql, threadId);
      return jsonOk({ asks });
    }),
  ),
);

const postAsksRoute = HttpRouter.add(
  "POST",
  "/api/thread-companion/asks",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
      const text = typeof body?.text === "string" ? body.text : "";
      if (!threadId || !text.trim()) return badRequest("threadId and text are required");
      const sourceMessageId =
        typeof body?.sourceMessageId === "string" ? body.sourceMessageId : null;
      const createdBy = typeof body?.createdBy === "string" ? body.createdBy : "user";
      const sql = yield* SqlClient.SqlClient;
      const added = yield* recordHumanAsks(sql, {
        threadId,
        text,
        sourceMessageId,
        createdBy,
      });
      const asks = yield* listOpenThreadAsks(sql, threadId);
      return jsonOk({ added, asks });
    }),
  ),
);

const patchAskRoute = HttpRouter.add(
  "PATCH",
  "/api/thread-companion/asks",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
      const askId = typeof body?.askId === "string" ? body.askId.trim() : "";
      const status = body?.status;
      if (
        !threadId ||
        !askId ||
        (status !== "open" && status !== "resolved" && status !== "dismissed")
      ) {
        return badRequest("threadId, askId, and valid status are required");
      }
      const resolvedNote = typeof body?.resolvedNote === "string" ? body.resolvedNote : null;
      const sql = yield* SqlClient.SqlClient;
      const asks = yield* updateThreadAskStatus(sql, {
        threadId,
        askId,
        status: status as ThreadAskStatus,
        resolvedNote,
      });
      return jsonOk({ asks });
    }),
  ),
);

const getQuickAskRoute = HttpRouter.add(
  "GET",
  "/api/thread-companion/quick-ask",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const threadId = getQueryParam(request.url, "threadId");
      if (!threadId) return badRequest("threadId is required");
      const sql = yield* SqlClient.SqlClient;
      const cards = yield* listQuickAnswers(sql, threadId);
      return jsonOk({ cards });
    }),
  ),
);

const postQuickAskRoute = HttpRouter.add(
  "POST",
  "/api/thread-companion/quick-ask",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
      const question = typeof body?.question === "string" ? body.question.trim() : "";
      const priorCardId = typeof body?.priorCardId === "string" ? body.priorCardId.trim() : null;
      if (!threadId || !question) return badRequest("threadId and question are required");
      const sql = yield* SqlClient.SqlClient;
      const card = yield* askQuickAnswer(sql, { threadId, question, priorCardId });
      const cards = yield* listQuickAnswers(sql, threadId);
      return jsonOk({ card, cards });
    }),
  ),
);

const postQuickAskPromoteRoute = HttpRouter.add(
  "POST",
  "/api/thread-companion/quick-ask/promote",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
      const cardId = typeof body?.cardId === "string" ? body.cardId.trim() : "";
      if (!threadId || !cardId) return badRequest("threadId and cardId are required");
      const sql = yield* SqlClient.SqlClient;
      const cards = yield* markQuickAnswerPromoted(sql, threadId, cardId);
      return jsonOk({ cards });
    }),
  ),
);

const deleteQuickAskRoute = HttpRouter.add(
  "DELETE",
  "/api/thread-companion/quick-ask",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const threadId = getQueryParam(request.url, "threadId");
      const cardId = getQueryParam(request.url, "cardId");
      if (!threadId || !cardId) return badRequest("threadId and cardId are required");
      const sql = yield* SqlClient.SqlClient;
      const cards = yield* dismissQuickAnswer(sql, threadId, cardId);
      return jsonOk({ cards });
    }),
  ),
);

const postRoutePromptRoute = HttpRouter.add(
  "POST",
  "/api/thread-companion/route-prompt",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
      const prompt = typeof body?.prompt === "string" ? body.prompt : "";
      if (!threadId || !prompt.trim()) return badRequest("threadId and prompt are required");
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* ServerSettings.ServerSettingsService;
      const ettinOn = yield* settings.getSettings.pipe(
        Effect.map((current) => isJonLabEnabled(current.jonLabsEnabled, "ettin")),
        Effect.orElseSucceed(() => true),
      );
      // An empty URL skips the Ettin classifier and falls back to the quick-ask router.
      const result = yield* routePromptWithContext(
        sql,
        { threadId, prompt },
        ettinOn ? {} : { ettinRouteUrl: "" },
      );
      return jsonOk(result);
    }),
  ),
);

const getActiveRunsRoute = HttpRouter.add(
  "GET",
  "/api/thread-companion/active-runs",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ activeRuns: number }>`
        SELECT COUNT(*) AS activeRuns FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
      `;
      return jsonOk({ activeRuns: Number(row?.activeRuns ?? 0) });
    }),
  ),
);

const postDrainForUpdateRoute = HttpRouter.add(
  "POST",
  "/api/thread-companion/drain-for-update",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const sql = yield* SqlClient.SqlClient;
      // Use the current provider turn, and count a human steer into an autonomous run too.
      const [row] = yield* sql<{ activeRuns: number; humanRunStreaming: number }>`
        SELECT COUNT(*) AS activeRuns,
          COALESCE(MAX(CASE WHEN run.status = 'running'
            AND (
              SELECT turn.status FROM orchestration_v2_projection_provider_turns turn
              WHERE turn.run_attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
              ORDER BY turn.ordinal DESC LIMIT 1
            ) = 'running'
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages message
              WHERE (message.message_id = json_extract(run.payload_json, '$.userMessageId')
                OR message.run_id = run.run_id)
                AND message.role = 'user'
                AND json_extract(message.payload_json, '$.createdBy') = 'user'
                AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
            ) THEN 1 ELSE 0 END), 0) AS humanRunStreaming
        FROM orchestration_v2_projection_runs run
        WHERE run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
      `;
      return jsonOk({
        activeRuns: Number(row?.activeRuns ?? 0),
        humanRunStreaming: Number(row?.humanRunStreaming) === 1,
      });
    }),
  ),
);

// Server-side gate so a stale or remote client cannot make T3 call ettin-serve while the lab is off.
const nextMoveLabEnabled = Effect.gen(function* () {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (settingsService._tag === "None") return true;
  const settings = yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => null));
  return settings === null || isJonLabEnabled(settings.jonLabsEnabled, "next-move-dialogue");
});

const postNextMoveRoute = HttpRouter.add(
  "POST",
  "/api/ettin/next-move",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      if (!(yield* nextMoveLabEnabled)) {
        return jsonOk({ ok: true, show: false, impressionId: "", modelVersion: "", options: [] });
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const res = yield* fetchNextMoveFromEttin(body);
      return jsonOk(res.data, res.status);
    }),
  ),
);

const postNextMoveFeedbackRoute = HttpRouter.add(
  "POST",
  "/api/ettin/next-move/feedback",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      if (!(yield* nextMoveLabEnabled)) return jsonOk({ ok: true });
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const res = yield* postNextMoveFeedbackToEttin(body);
      return jsonOk(res.data, res.status);
    }),
  ),
);

const postNextMoveMessageRoute = HttpRouter.add(
  "POST",
  "/api/ettin/next-move/message",
  withAuthAndLimit(
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      if (!(yield* nextMoveLabEnabled)) return jsonOk({ ok: true });
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* readBodyRecord(request);
      const res = yield* postNextMoveMessageToEttin(body);
      return jsonOk(res.data, res.status);
    }),
  ),
);

export const layer = Layer.mergeAll(
  getAsksRoute,
  postAsksRoute,
  patchAskRoute,
  getQuickAskRoute,
  postQuickAskRoute,
  postQuickAskPromoteRoute,
  deleteQuickAskRoute,
  postRoutePromptRoute,
  getActiveRunsRoute,
  postDrainForUpdateRoute,
  postNextMoveRoute,
  postNextMoveFeedbackRoute,
  postNextMoveMessageRoute,
);
