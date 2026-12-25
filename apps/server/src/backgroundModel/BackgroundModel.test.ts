import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundModel from "./BackgroundModel.ts";

const Answer = Schema.Struct({ ok: Schema.Boolean });

const harness = (
  status: number,
  responseBody: unknown = { choices: [{ message: { content: '{"ok":true}' } }] },
) => {
  const sent: Array<{ url: string; authorization: string | undefined; body: string }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      sent.push({
        url: request.url,
        authorization: request.headers.authorization,
        body: new TextDecoder().decode(body),
      });
      return HttpClientResponse.fromWeb(request, Response.json(responseBody, { status }));
    }),
  );
  const provide = <A, E>(
    use: (model: BackgroundModel.BackgroundModel["Service"]) => Effect.Effect<A, E>,
  ) =>
    BackgroundModel.make.pipe(
      Effect.flatMap(use),
      Effect.provide(
        Layer.mergeAll(ServerSettings.layerTest({}), Layer.succeed(HttpClient.HttpClient, client)),
      ),
    );
  const ask = provide((model) =>
    model.ask({
      prompt: "token=abcdef0123456789 from jon@example.com",
      schema: Answer,
      timeout: "5 seconds",
    }),
  );
  return { ask, provide, sent };
};

it.effect("asks the local server for enforced JSON, with no key and secrets removed", () =>
  Effect.gen(function* () {
    const { ask, sent } = harness(200);
    assert.deepEqual((yield* ask).value, { ok: true });
    assert.equal(sent[0]?.url, "http://127.0.0.1:8088/v1/chat/completions");
    assert.isUndefined(sent[0]?.authorization);
    assert.include(sent[0]?.body, '"json_schema"');
    assert.notInclude(sent[0]?.body, "abcdef0123456789");
    assert.notInclude(sent[0]?.body, "example.com");
  }),
);

it.effect("calls /v1/memory/recall and /v1/thread/review with redacted payloads", () =>
  Effect.gen(function* () {
    const recallH = harness(200, { ids: [41], model: "bekko+ettin-fp32", millis: 24 });
    const recalled = yield* recallH.provide((model) =>
      model.recall({
        threadId: "thread-1",
        project: "OpenARK",
        task: "sea creature looks washed out token=abcdef0123456789",
        entries: [{ id: 41, text: "OpenARK visual parity" }],
        maxResults: 5,
        timeout: "3 seconds",
      }),
    );
    assert.deepEqual(recalled.value.ids, [41]);
    assert.equal(recalled.model, "bekko+ettin-fp32");
    assert.equal(recalled.millis, 24);
    assert.equal(recallH.sent[0]?.url, "http://127.0.0.1:8088/v1/memory/recall");
    assert.notInclude(recallH.sent[0]?.body, "abcdef0123456789");

    const reviewH = harness(200, { ok: true, model: "ettin-gk+lfm2.5-f16", millis: 1200 });
    const reviewed = yield* reviewH.provide((model) =>
      model.review({
        project: "OpenARK",
        digest: "FINAL REPLY from jon@example.com",
        schema: Answer,
        timeout: "5 seconds",
      }),
    );
    assert.deepEqual(reviewed.value, { ok: true });
    assert.equal(reviewed.model, "ettin-gk+lfm2.5-f16");
    assert.equal(reviewH.sent[0]?.url, "http://127.0.0.1:8088/v1/thread/review");
    assert.notInclude(reviewH.sent[0]?.body, "example.com");
  }),
);

it.effect("says where it looked when the server fails", () =>
  Effect.gen(function* () {
    const error = yield* harness(503).ask.pipe(Effect.flip);
    assert.include(error.message, "127.0.0.1:8088");
    assert.include(error.message, "HTTP 503");
  }),
);
