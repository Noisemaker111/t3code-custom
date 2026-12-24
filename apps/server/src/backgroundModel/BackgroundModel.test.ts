import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundModel from "./BackgroundModel.ts";

const Answer = Schema.Struct({ ok: Schema.Boolean });

const harness = (status: number) => {
  const sent: Array<{ url: string; authorization: string | undefined; body: string }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      sent.push({
        url: request.url,
        authorization: request.headers.authorization,
        body: new TextDecoder().decode(body),
      });
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }, { status }),
      );
    }),
  );
  const ask = BackgroundModel.make.pipe(
    Effect.flatMap((model) =>
      model.ask({
        prompt: "token=abcdef0123456789 from jon@example.com",
        schema: Answer,
        timeout: "5 seconds",
      }),
    ),
    Effect.provide(
      Layer.mergeAll(ServerSettings.layerTest({}), Layer.succeed(HttpClient.HttpClient, client)),
    ),
  );
  return { ask, sent };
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

it.effect("says where it looked when the server fails", () =>
  Effect.gen(function* () {
    const error = yield* harness(503).ask.pipe(Effect.flip);
    assert.include(error.message, "127.0.0.1:8088");
    assert.include(error.message, "HTTP 503");
  }),
);
