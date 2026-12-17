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
import * as ThreadCompanionHttp from "./http.ts";
import {
  extractHumanAskText,
  formatOpenAsksForHandoff,
  isGenuineHumanAskMessage,
  listOpenThreadAsks,
  recordHumanAsks,
  splitHumanAsks,
  updateThreadAskStatus,
} from "./ThreadAsksStore.ts";
import {
  askQuickAnswer,
  buildLiveThreadSnapshot,
  dismissQuickAnswer,
  listQuickAnswers,
  markQuickAnswerPromoted,
  routePromptWithContext,
} from "./QuickAnswerService.ts";

const runWithMemoryDb = <A, E>(fn: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* fn(sql);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const layerUpdateTest = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "thread-companion-update-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("drain-for-update", () => {
  it.live(
    "reports idle, autonomous work, and streaming human turns through the authenticated route",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const operate = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
        const read = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
        const routes = ThreadCompanionHttp.layer.pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const post = (token: string) =>
          Effect.promise(() =>
            handler(
              new Request("http://localhost/api/thread-companion/drain-for-update", {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
              }),
            ),
          );
        const check = (activeRuns: number, humanRunStreaming: boolean) =>
          Effect.gen(function* () {
            const response = yield* post(operate.token);
            expect(response.status).toBe(200);
            expect(response.headers.get("cache-control")).toBe("no-store");
            expect(yield* Effect.promise(() => response.json())).toEqual({
              activeRuns,
              humanRunStreaming,
            });
          });

        expect((yield* post(read.token)).status).toBe(403);
        yield* check(0, false);

        const now = "2026-12-17T00:00:00Z";
        const addPrompt = (id: string, runId: string, payload: object) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (${id}, 'thread-update', ${runId}, 'user', 0, ${now}, ${now}, ${JSON.stringify(payload)})
      `;
        const addTurn = (runId: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
          payload_json
        ) VALUES (${`turn-${runId}`}, 'thread-update', ${`provider-${runId}`}, ${`node-${runId}`},
          ${`attempt-${runId}`}, 1, 'running', '{}')
      `;
        const addRun = (id: string, ordinal: number, status: string, prompt: object) =>
          Effect.gen(function* () {
            const messageId = `prompt-${id}`;
            yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES (${id}, 'thread-update', ${ordinal}, 'codex', ${status}, ${now},
              ${JSON.stringify({ userMessageId: messageId, activeAttemptId: `attempt-${id}` })})
          `;
            yield* addPrompt(messageId, id, prompt);
          });

        yield* addRun("scheduled", 1, "running", { createdBy: "user", scheduledTaskId: "lead" });
        yield* addTurn("scheduled");
        yield* addRun("agent", 2, "running", { createdBy: "agent" });
        yield* addTurn("agent");
        yield* addRun("human", 3, "queued", { createdBy: "user" });
        yield* addRun("finished", 4, "completed", { createdBy: "user" });
        yield* check(3, false);

        yield* addPrompt("human-steer", "agent", { createdBy: "user" });
        yield* check(3, true);
        yield* sql`UPDATE orchestration_v2_projection_provider_turns SET status = 'completed'
        WHERE provider_turn_id = 'turn-agent'`;
        yield* check(3, false);

        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = 'human'`;
        yield* addTurn("human");
        yield* check(3, true);
      }).pipe(Effect.provide(layerUpdateTest)),
  );
});

describe("ThreadAsksStore", () => {
  it("strips T3 wrappers and preserves user comments from assistant_citations", () => {
    const raw = [
      "<t3_code_instructions>ignore me</t3_code_instructions>",
      "<user_request>",
      "[assistant-quote-1] Fix the quick answer card and keep open asks visible.",
      "<assistant_citations>",
      JSON.stringify([
        {
          id: "assistant-quote-1",
          citation: {
            text: "assistant prose that must not become a user ask",
            comment: "also drop ember router from the picker",
          },
        },
      ]),
      "</assistant_citations>",
      "</user_request>",
    ].join("\n");

    const extracted = extractHumanAskText(raw);
    expect(extracted).toContain("Fix the quick answer card and keep open asks visible.");
    expect(extracted).toContain("also drop ember router from the picker");
    expect(extracted).not.toContain("assistant prose that must not become a user ask");
    expect(extracted).not.toContain("ignore me");
  });

  it("rejects peer agent messages, delegate completions, and pure acknowledgements", () => {
    expect(
      isGenuineHumanAskMessage(
        '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nPlease enforce a mandatory YES/NO banner.',
        "user",
      ),
    ).toBe(false);
    expect(
      isGenuineHumanAskMessage(
        "Delegated task node:123 [completed]: Please update all docs.",
        "user",
      ),
    ).toBe(false);
    expect(isGenuineHumanAskMessage("Fix the login bug right away.", "agent")).toBe(false);
    expect(isGenuineHumanAskMessage("looks good", "user")).toBe(false);
    expect(isGenuineHumanAskMessage("Fix the login bug right away.", "user")).toBe(true);
  });

  it("splits multi-item lists and preserves multi-sentence prose whole", () => {
    const listAsks = splitHumanAsks(
      "1. Fix the speaker bug in handoffs\n2. Add the quick answer card\n3. Keep the open asks list visible",
    );
    expect(listAsks.length).toBe(3);
    expect(listAsks[2]?.quote).toBe("Keep the open asks list visible");

    const prose =
      "Let's fix the quick answer card and also make sure we never drop the third feature when the chat gets long.";
    const proseAsks = splitHumanAsks(prose);
    expect(proseAsks.length).toBe(1);
    expect(proseAsks[0]?.quote).toBe(prose);
  });

  it.effect("records, deduplicates, formats for handoff, and resolves asks cleanly in SQLite", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        const added = yield* recordHumanAsks(sql, {
          threadId: "thread-asks-1",
          text: "- Fix handoff speaker labels\n- Add quick answer side lane\n- Remove ember router from model picker",
          createdBy: "user",
        });
        expect(added.length).toBe(3);

        // Agent-authored messages are rejected even with imperative wording
        const ignored = yield* recordHumanAsks(sql, {
          threadId: "thread-asks-1",
          text: "Always print a Ship Readiness banner at the top.",
          createdBy: "agent",
        });
        expect(ignored.length).toBe(0);

        // Duplicate human ask is not inserted twice
        const dup = yield* recordHumanAsks(sql, {
          threadId: "thread-asks-1",
          text: "Fix handoff speaker labels",
          createdBy: "user",
        });
        expect(dup.length).toBe(0);

        const openBefore = yield* listOpenThreadAsks(sql, "thread-asks-1");
        expect(openBefore.length).toBe(3);

        const handoffText = formatOpenAsksForHandoff(openBefore);
        expect(handoffText).toContain("Fix handoff speaker labels");
        expect(handoffText).toContain("Remove ember router from model picker");

        const openAfter = yield* updateThreadAskStatus(sql, {
          threadId: "thread-asks-1",
          askId: openBefore[0]!.askId,
          status: "resolved",
          resolvedNote: "done",
        });
        expect(openAfter.length).toBe(2);
        expect(openAfter.some((a) => a.askId === openBefore[0]!.askId)).toBe(false);
      }),
    ),
  );
});

describe("QuickAnswerService", () => {
  const seedRouteThread = (sql: SqlClient.SqlClient, threadId: string) =>
    Effect.gen(function* () {
      const now = "2026-12-16T20:00:00.000Z";
      yield* sql.unsafe(
        `INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, 'antigravity', 'full-access', 'default', ?, ?, ?)`,
        [threadId, "proj-1", "Route Test Thread", now, now, JSON.stringify({})],
      );
      yield* sql.unsafe(
        `INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
         VALUES ('run-route', ?, 1, 'antigravity', 'running', ?, '{}')`,
        [threadId, now],
      );
      yield* sql.unsafe(
        `INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
         VALUES ('sub-route', ?, 'node-1', 'opencode', 'child-route', 'delegated_task', 'running', ?, ?)`,
        [threadId, now, JSON.stringify({ summary: "Auditing UI layout" })],
      );
      yield* sql.unsafe(
        `INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
         VALUES ('msg-route', ?, 'user', 0, ?, ?, ?)`,
        [threadId, now, now, JSON.stringify({ text: "Build the quick answer card." })],
      );
    });

  const routeFetch = (content: string, onBody?: (body: string) => void) => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      onBody?.(String(init?.body ?? ""));
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    return { fetchImpl, calls: () => calls };
  };

  const ettinOfflineFetch = (async () => {
    throw new Error("ettin offline");
  }) as typeof fetch;

  const ettinFetch = (payload: Record<string, unknown>, onBody?: (body: string) => void) => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      onBody?.(String(init?.body ?? ""));
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    return { fetchImpl, calls: () => calls };
  };

  it.effect(
    "routes a snapshot-only status check to side_lane in a single call and persists the card outside main messages",
    () =>
      runWithMemoryDb((sql) =>
        Effect.gen(function* () {
          yield* seedRouteThread(sql, "thread-route-1");
          let receivedBody = "";
          const { fetchImpl, calls } = routeFetch(
            JSON.stringify({
              route: "side_lane",
              reason: "status-only",
              answer: "Still running — one worker is auditing the UI layout right now.",
            }),
            (body) => {
              receivedBody = body;
            },
          );

          const result = yield* routePromptWithContext(
            sql,
            { threadId: "thread-route-1", prompt: "still working?" },
            {
              fetchImpl,
              ettinFetchImpl: ettinOfflineFetch,
              endpoint: "http://127.0.0.1:8319/v1/chat/completions",
            },
          );

          expect(result.route).toBe("side_lane");
          expect(result.reason).toBe("status-only");
          expect(result.card?.answer).toContain("Still running");
          expect(result.card?.question).toBe("still working?");
          expect(result.cards?.length).toBe(1);
          expect(result.cards?.[0]?.cardId).toBe(result.card?.cardId);
          expect(calls()).toBe(1);

          const body = JSON.parse(receivedBody) as Record<string, unknown>;
          expect(body.model).toBe("muse-ember-1.1");
          expect(body.temperature).toBe(0);
          expect(body.reasoning_effort).toBe("minimal");
          expect(body.max_tokens).toBe(350);
          expect(body.response_format).toEqual({ type: "json_object" });
          expect(receivedBody).toContain("Auditing UI layout");
          expect(receivedBody).toContain("still working?");

          // Persisted outside main chat messages, and main messages untouched.
          const stored = yield* listQuickAnswers(sql, "thread-route-1");
          expect(stored.length).toBe(1);
          expect(stored[0]?.answer).toContain("Still running");
          const mainMsgs = yield* sql.unsafe<Record<string, unknown>>(
            `SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_messages WHERE thread_id = 'thread-route-1'`,
          );
          expect(Number(mainMsgs[0]?.cnt ?? 0)).toBe(1);
        }),
      ),
  );

  it.effect("passes instructions through to main_chat without persisting a card", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-route-2");
        const { fetchImpl, calls } = routeFetch(
          JSON.stringify({
            route: "main_chat",
            reason: "instruction-requires-work",
            answer: "",
          }),
        );

        const result = yield* routePromptWithContext(
          sql,
          { threadId: "thread-route-2", prompt: "go ahead and fix that login bug" },
          {
            fetchImpl,
            ettinFetchImpl: ettinOfflineFetch,
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );

        expect(result.route).toBe("main_chat");
        expect(result.reason).toBe("instruction-requires-work");
        expect(result.card).toBeUndefined();
        expect(calls()).toBe(1);
        expect((yield* listQuickAnswers(sql, "thread-route-2")).length).toBe(0);
      }),
    ),
  );

  it.effect("fails open to main_chat on backend error, timeout, and invalid JSON", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-route-3");

        const throwingFetch = (async () => {
          throw new Error("The operation was aborted due to timeout");
        }) as typeof fetch;
        const onError = yield* routePromptWithContext(
          sql,
          { threadId: "thread-route-3", prompt: "still working?" },
          {
            fetchImpl: throwingFetch,
            ettinFetchImpl: ettinOfflineFetch,
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );
        expect(onError.route).toBe("main_chat");
        expect(onError.card).toBeUndefined();

        const { fetchImpl: invalidFetch } = routeFetch("this is not json");
        const onInvalid = yield* routePromptWithContext(
          sql,
          { threadId: "thread-route-3", prompt: "still working?" },
          {
            fetchImpl: invalidFetch,
            ettinFetchImpl: ettinOfflineFetch,
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );
        expect(onInvalid.route).toBe("main_chat");
        expect(onInvalid.card).toBeUndefined();
        expect((yield* listQuickAnswers(sql, "thread-route-3")).length).toBe(0);
      }),
    ),
  );

  it.effect("ettin main_chat returns immediately with zero Ember calls", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-ettin-1");
        let ettinBody = "";
        const ettin = ettinFetch({ loaded: true, route: "main_chat" }, (body) => {
          ettinBody = body;
        });
        const ember = routeFetch(
          JSON.stringify({
            route: "side_lane",
            reason: "status-only",
            answer: "Still running — one worker is auditing the UI layout right now.",
          }),
        );

        const result = yield* routePromptWithContext(
          sql,
          { threadId: "thread-ettin-1", prompt: "go fix that login bug" },
          {
            fetchImpl: ember.fetchImpl,
            ettinFetchImpl: ettin.fetchImpl,
            ettinRouteUrl: "http://127.0.0.1:47842/route-prompt",
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );

        expect(result.route).toBe("main_chat");
        expect(result.reason).toBe("ettin-local");
        expect(result.card).toBeUndefined();
        expect(ettin.calls()).toBe(1);
        expect(ember.calls()).toBe(0);
        expect((yield* listQuickAnswers(sql, "thread-ettin-1")).length).toBe(0);

        const payload = JSON.parse(ettinBody) as Record<string, unknown>;
        expect(payload.prompt).toBe("go fix that login bug");
        expect(String(payload.context)).toContain("run_status=");
        expect(String(payload.context)).toContain("workers=");
      }),
    ),
  );

  it.effect("ettin side_lane calls Ember once to write the answer and persists the card", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-ettin-2");
        const ettin = ettinFetch({ loaded: true, route: "side_lane" });
        const ember = routeFetch("Still running — one worker is auditing the UI layout right now.");

        const result = yield* routePromptWithContext(
          sql,
          { threadId: "thread-ettin-2", prompt: "still working?" },
          {
            fetchImpl: ember.fetchImpl,
            ettinFetchImpl: ettin.fetchImpl,
            ettinRouteUrl: "http://127.0.0.1:47842/route-prompt",
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );

        expect(result.route).toBe("side_lane");
        expect(result.reason).toBe("ettin-local");
        expect(result.card?.answer).toContain("Still running");
        expect(result.card?.question).toBe("still working?");
        expect(result.cards?.length).toBe(1);
        expect(result.cards?.[0]?.cardId).toBe(result.card?.cardId);
        expect(ettin.calls()).toBe(1);
        expect(ember.calls()).toBe(1);

        const stored = yield* listQuickAnswers(sql, "thread-ettin-2");
        expect(stored.length).toBe(1);
        expect(stored[0]?.answer).toContain("Still running");
      }),
    ),
  );

  it.effect("ettin uncertain or not loaded falls back to the Ember router", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-ettin-3");

        const uncertain = ettinFetch({ loaded: true, route: "uncertain" });
        const ember = routeFetch(
          JSON.stringify({
            route: "side_lane",
            reason: "status-only",
            answer: "Still running — one worker is auditing the UI layout right now.",
          }),
        );
        const onUncertain = yield* routePromptWithContext(
          sql,
          { threadId: "thread-ettin-3", prompt: "still working?" },
          {
            fetchImpl: ember.fetchImpl,
            ettinFetchImpl: uncertain.fetchImpl,
            ettinRouteUrl: "http://127.0.0.1:47842/route-prompt",
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );
        expect(onUncertain.route).toBe("side_lane");
        expect(onUncertain.reason).toBe("status-only");
        expect(onUncertain.card?.answer).toContain("Still running");
        expect(uncertain.calls()).toBe(1);
        expect(ember.calls()).toBe(1);

        const notLoaded = ettinFetch({ loaded: false, route: "main_chat" });
        const ember2 = routeFetch(
          JSON.stringify({
            route: "main_chat",
            reason: "instruction-requires-work",
            answer: "",
          }),
        );
        const onNotLoaded = yield* routePromptWithContext(
          sql,
          { threadId: "thread-ettin-3", prompt: "go fix that login bug" },
          {
            fetchImpl: ember2.fetchImpl,
            ettinFetchImpl: notLoaded.fetchImpl,
            ettinRouteUrl: "http://127.0.0.1:47842/route-prompt",
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );
        expect(onNotLoaded.route).toBe("main_chat");
        expect(onNotLoaded.reason).toBe("instruction-requires-work");
        expect(onNotLoaded.card).toBeUndefined();
        expect(ember2.calls()).toBe(1);
      }),
    ),
  );

  it.effect("ettin offline falls back to the Ember router", () =>
    runWithMemoryDb((sql) =>
      Effect.gen(function* () {
        yield* seedRouteThread(sql, "thread-ettin-4");
        const ember = routeFetch(
          JSON.stringify({
            route: "main_chat",
            reason: "instruction-requires-work",
            answer: "",
          }),
        );

        const result = yield* routePromptWithContext(
          sql,
          { threadId: "thread-ettin-4", prompt: "go fix that login bug" },
          {
            fetchImpl: ember.fetchImpl,
            ettinFetchImpl: ettinOfflineFetch,
            ettinRouteUrl: "http://127.0.0.1:47842/route-prompt",
            endpoint: "http://127.0.0.1:8319/v1/chat/completions",
          },
        );

        expect(result.route).toBe("main_chat");
        expect(result.reason).toBe("instruction-requires-work");
        expect(result.card).toBeUndefined();
        expect(ember.calls()).toBe(1);
        expect((yield* listQuickAnswers(sql, "thread-ettin-4")).length).toBe(0);
      }),
    ),
  );

  it.effect(
    "reads live snapshot and stores quick answer completely outside main chat messages",
    () =>
      runWithMemoryDb((sql) =>
        Effect.gen(function* () {
          const now = "2026-12-16T20:00:00.000Z";
          yield* sql.unsafe(
            `INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
           VALUES (?, ?, ?, 'antigravity', 'full-access', 'default', ?, ?, ?)`,
            ["thread-qa-1", "proj-1", "Quick Ask Test Thread", now, now, JSON.stringify({})],
          );
          yield* sql.unsafe(
            `INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
           VALUES ('run-1', 'thread-qa-1', 1, 'antigravity', 'running', ?, '{}')`,
            [now],
          );
          yield* sql.unsafe(
            `INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
           VALUES ('sub-1', 'thread-qa-1', 'node-1', 'opencode', 'child-1', 'delegated_task', 'running', ?, ?)`,
            [now, JSON.stringify({ summary: "Auditing UI layout" })],
          );
          yield* sql.unsafe(
            `INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
           VALUES ('msg-1', 'thread-qa-1', 'user', 0, ?, ?, ?)`,
            [now, now, JSON.stringify({ text: "Build the quick answer card." })],
          );
          yield* recordHumanAsks(sql, {
            threadId: "thread-qa-1",
            text: "Build the quick answer card.",
            createdBy: "user",
          });

          const snap = yield* buildLiveThreadSnapshot(sql, "thread-qa-1");
          expect(snap.threadTitle).toBe("Quick Ask Test Thread");
          expect(snap.activeRunStatus).toBe("running");
          expect(snap.childThreads.length).toBe(1);
          expect(snap.recentMessages.length).toBe(1);
          expect(snap.openAsks.length).toBe(1);

          let receivedBody = "";
          const mockFetch: typeof fetch = (async (_url, init) => {
            receivedBody = String(init?.body ?? "");
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: "Still running — one worker is auditing the UI layout right now.",
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch;

          const card = yield* askQuickAnswer(
            sql,
            { threadId: "thread-qa-1", question: "still working?" },
            { fetchImpl: mockFetch, endpoint: "http://127.0.0.1:8319/v1/chat/completions" },
          );

          expect(card.answer).toContain("Still running");
          expect(receivedBody).toContain("Auditing UI layout");
          expect(receivedBody).toContain("Build the quick answer card.");

          // Main chat message table MUST remain untouched (still 1 row)
          const mainMsgs = yield* sql.unsafe<Record<string, unknown>>(
            `SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_messages WHERE thread_id = 'thread-qa-1'`,
          );
          expect(Number(mainMsgs[0]?.cnt ?? 0)).toBe(1);

          // Promote + dismiss lifecycle
          const promoted = yield* markQuickAnswerPromoted(sql, "thread-qa-1", card.cardId);
          expect(promoted[0]?.promotedAt).not.toBeNull();

          const afterDismiss = yield* dismissQuickAnswer(sql, "thread-qa-1", card.cardId);
          expect(afterDismiss.length).toBe(0);
          expect((yield* listQuickAnswers(sql, "thread-qa-1")).length).toBe(0);
        }),
      ),
  );
});
