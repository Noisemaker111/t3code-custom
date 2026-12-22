import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadCompanionHttp from "./http.ts";
import {
  fetchNextMoveFromEttin,
  postNextMoveFeedbackToEttin,
  postNextMoveMessageToEttin,
} from "./NextMoveService.ts";

const layerRouteTest = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "next-move-http-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("NextMoveService", () => {
  it.effect("validates required fields and action enum before calling upstream", () =>
    Effect.gen(function* () {
      let called = false;
      const fetchFn = (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      const missingRun = yield* fetchNextMoveFromEttin({ threadId: "t-1" }, { fetchFn });
      expect(missingRun.status).toBe(400);
      expect(missingRun.data.ok).toBe(false);
      expect(missingRun.data.show).toBe(false);

      const badAction = yield* postNextMoveFeedbackToEttin(
        { impressionId: "imp-1", threadId: "t-1", runId: "r-1", action: "unknown" },
        { fetchFn },
      );
      expect(badAction.status).toBe(400);
      expect(badAction.data.ok).toBe(false);

      const missingImp = yield* postNextMoveFeedbackToEttin(
        { threadId: "t-1", runId: "r-1", action: "dismiss" },
        { fetchFn },
      );
      expect(missingImp.status).toBe(400);
      expect(called).toBe(false);
    }),
  );

  it.effect("abstains cleanly on HTTP 404 from Ettin without fabricating filler", () =>
    Effect.gen(function* () {
      const fetchFn = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;
      const res = yield* fetchNextMoveFromEttin(
        {
          threadId: "t-1",
          runId: "r-1",
          lastAssistantText: "Done.",
          facts: { bgWorkRunning: false, lastExitCode: 0 },
        },
        { ettinUrl: "http://127.0.0.1:47842", fetchFn },
      );
      expect(res.status).toBe(200);
      expect(res.data).toEqual({
        ok: true,
        show: false,
        impressionId: "",
        modelVersion: "",
        options: [],
        questions: [],
      });
    }),
  );

  it.effect("passes multi-question payloads through even when flat options are empty", () =>
    Effect.gen(function* () {
      const fetchFn = (async () =>
        Response.json({
          ok: true,
          show: true,
          impressionId: "imp-q",
          modelVersion: "next-move-writer-v3",
          options: [],
          questions: [
            {
              id: "q-gutters",
              label: "Gutters app",
              text: "Release all of it?",
              options: [
                { id: "wq-1", slot: 0, text: "Yes, release all of it" },
                { id: "wq-2", slot: 1, text: "Hold off" },
              ],
            },
            {
              id: "q-site",
              label: "That site",
              text: "Cancel it?",
              options: [
                { id: "wq-3", slot: 0, text: "No, keep it" },
                { id: "wq-4", slot: 1, text: "Yes, cancel it" },
              ],
            },
            { id: "bad", label: "Missing opts", text: "Drop me?", options: [] },
          ],
        })) as typeof fetch;

      const res = yield* fetchNextMoveFromEttin(
        { threadId: "t-1", runId: "r-2", lastAssistantText: "Two questions." },
        { fetchFn },
      );
      expect(res.status).toBe(200);
      expect(res.data.show).toBe(true);
      expect(res.data.questions).toHaveLength(2);
      expect(res.data.questions?.map((q) => q.id)).toEqual(["q-gutters", "q-site"]);
    }),
  );

  it.effect("passes the writer's need tags through and reports a bar still being written", () =>
    Effect.gen(function* () {
      let pending = true;
      const fetchFn = (async () =>
        Response.json(
          pending
            ? { ok: true, show: false, pending: true, impressionId: "", options: [] }
            : {
                ok: true,
                show: true,
                impressionId: "imp-w",
                modelVersion: "next-move-writer-v1",
                need: "CORRECTION",
                options: [
                  {
                    id: "w-1",
                    slot: 0,
                    text: "That's the old bar, swap first",
                    kind: "CORRECTION",
                  },
                  { id: "w-2", slot: 1, text: "Show the screenshot", kind: "VERIFICATION" },
                ],
              },
        )) as typeof fetch;
      const body = { threadId: "t-1", runId: "r-1", lastAssistantText: "Done." };
      const first = yield* fetchNextMoveFromEttin(body, { fetchFn });
      expect(first.data.pending).toBe(true);
      expect(first.data.show).toBe(false);
      pending = false;
      const ready = yield* fetchNextMoveFromEttin(body, { fetchFn });
      expect(ready.data.need).toBe("CORRECTION");
      expect(ready.data.options.map((o) => o.kind)).toEqual(["CORRECTION", "VERIFICATION"]);
    }),
  );

  it.effect("preserves Ettin blind-shuffled option order and forwards feedback payloads", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; body: unknown }> = [];
      const shuffled = [
        { id: "opt-z", slot: 0, text: "Check logs first" },
        { id: "opt-a", slot: 1, text: "Run the test suite" },
        { id: "opt-m", slot: 2, text: "Show the diff" },
        { id: "opt-b", slot: 3, text: "Hold off for now" },
      ];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        seen.push({ url, body });
        if (url.endsWith("/next-move")) {
          return Response.json({
            ok: true,
            show: true,
            impressionId: "imp-99",
            modelVersion: "bandit-v1",
            options: shuffled,
          });
        }
        return Response.json({ ok: true });
      }) as typeof fetch;

      const nm = yield* fetchNextMoveFromEttin(
        {
          threadId: "t-1",
          runId: "r-9",
          project: "customize",
          lastAssistantText: "Tests passed.",
          facts: {
            bgWorkRunning: false,
            lastExitCode: 0,
            checkPassed: true,
            failStreak: 0,
            openIncidents: 1,
            unverifiedClaim: false,
          },
        },
        { ettinUrl: "http://127.0.0.1:47842", fetchFn },
      );
      expect(nm.status).toBe(200);
      expect(nm.data.show).toBe(true);
      expect(nm.data.impressionId).toBe("imp-99");
      expect(nm.data.options).toEqual(shuffled);

      const fb = yield* postNextMoveFeedbackToEttin(
        {
          impressionId: "imp-99",
          threadId: "t-1",
          runId: "r-9",
          action: "accept",
          selectedId: "opt-m",
          selectedSlot: 2,
          sentText: "Show the diff",
          latencyMs: 842.7,
        },
        { ettinUrl: "http://127.0.0.1:47842", fetchFn },
      );
      expect(fb.status).toBe(200);
      expect(fb.data).toEqual({ ok: true });

      const editFb = yield* postNextMoveFeedbackToEttin(
        {
          impressionId: "imp-99",
          threadId: "t-1",
          runId: "r-9",
          action: "edit",
          selectedId: "opt-m",
          selectedSlot: 2,
          editedText: "Show the diff for NextMove only",
          sentText: "Show the diff for NextMove only",
          latencyMs: 1510.2,
        },
        { ettinUrl: "http://127.0.0.1:47842", fetchFn },
      );
      expect(editFb.status).toBe(200);
      expect(editFb.data).toEqual({ ok: true });

      expect(seen[0]?.url).toBe("http://127.0.0.1:47842/next-move");
      expect(seen[1]).toEqual({
        url: "http://127.0.0.1:47842/next-move/feedback",
        body: {
          impressionId: "imp-99",
          threadId: "t-1",
          runId: "r-9",
          action: "accept",
          selectedId: "opt-m",
          selectedSlot: 2,
          sentText: "Show the diff",
          latencyMs: 843,
        },
      });
      expect(seen[2]).toEqual({
        url: "http://127.0.0.1:47842/next-move/feedback",
        body: {
          impressionId: "imp-99",
          threadId: "t-1",
          runId: "r-9",
          action: "edit",
          selectedId: "opt-m",
          selectedSlot: 2,
          editedText: "Show the diff for NextMove only",
          sentText: "Show the diff for NextMove only",
          latencyMs: 1510,
        },
      });
    }),
  );

  it.live("enforces AuthOrchestrationOperateScope on /api/ettin/next-move routes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const operate = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
      const read = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
      const routes = ThreadCompanionHttp.layer.pipe(
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        Layer.provideMerge(ServerSettings.layerTest()),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const nmForbidden = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/ettin/next-move", {
            method: "POST",
            headers: {
              authorization: `Bearer ${read.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ threadId: "t-1", runId: "r-1" }),
          }),
        ),
      );
      expect(nmForbidden.status).toBe(403);

      const nmBad = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/ettin/next-move", {
            method: "POST",
            headers: {
              authorization: `Bearer ${operate.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ threadId: "t-1" }),
          }),
        ),
      );
      expect(nmBad.status).toBe(400);

      const fbBad = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/ettin/next-move/feedback", {
            method: "POST",
            headers: {
              authorization: `Bearer ${operate.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              impressionId: "imp-1",
              threadId: "t-1",
              runId: "r-1",
              action: "invalid",
            }),
          }),
        ),
      );
      expect(fbBad.status).toBe(400);

      const msgForbidden = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/ettin/next-move/message", {
            method: "POST",
            headers: {
              authorization: `Bearer ${read.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ threadId: "t-1", sentText: "Yes ship it" }),
          }),
        ),
      );
      expect(msgForbidden.status).toBe(403);

      const msgBad = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/ettin/next-move/message", {
            method: "POST",
            headers: {
              authorization: `Bearer ${operate.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ threadId: "t-1" }),
          }),
        ),
      );
      expect(msgBad.status).toBe(400);
    }).pipe(Effect.provide(layerRouteTest)),
  );

  it.effect("forwards outgoing Jon messages to Ettin /next-move/message", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; body: unknown }> = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true, queued: true });
      }) as typeof fetch;

      const bad = yield* postNextMoveMessageToEttin({ threadId: "t-1" }, { fetchFn });
      expect(bad.status).toBe(400);
      expect(seen).toHaveLength(0);

      const ok = yield* postNextMoveMessageToEttin(
        { threadId: "t-1", sentText: "Hold off for now", source: "jon_typed", project: "ettin" },
        { ettinUrl: "http://127.0.0.1:47842", fetchFn },
      );
      expect(ok.status).toBe(200);
      expect(ok.data.ok).toBe(true);
      expect(seen).toEqual([
        {
          url: "http://127.0.0.1:47842/next-move/message",
          body: {
            threadId: "t-1",
            sentText: "Hold off for now",
            source: "jon_typed",
            project: "ettin",
          },
        },
      ]);
    }),
  );
});
