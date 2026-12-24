/**
 * The tiny model behind memory recall and thread review, on a local OpenAI-compatible server such
 * as `llama-server` on the CPU. There is no key and no cloud fallback: nothing here can spend.
 */
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import { extractJsonObject, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";

const SECRETS =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|(?<=(password|passwd|token|secret|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',}]{8,})/gi;
const EMAILS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Credentials and addresses stay out of the model's input, and so out of notes and cards. */
export const redact = (text: string) =>
  text.replace(SECRETS, "[secret]").replace(EMAILS, "[email]");

export class BackgroundModelError extends Schema.TaggedError<BackgroundModelError>()(
  "BackgroundModelError",
  { message: Schema.String },
) {}

export interface BackgroundReply<A> {
  readonly value: A;
  readonly model: string;
  readonly millis: number;
}

export class BackgroundModel extends Context.Service<
  BackgroundModel,
  {
    readonly ask: <S extends Schema.Top>(input: {
      readonly prompt: string;
      /** The reply's shape, which the server is asked to enforce. */
      readonly schema: S;
      readonly timeout: Duration.Input;
    }) => Effect.Effect<BackgroundReply<S["Type"]>, BackgroundModelError, S["DecodingServices"]>;
  }
>()("t3/backgroundModel/BackgroundModel") {}

const Completion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
  ),
});

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const client = yield* HttpClient.HttpClient;

  const ask: BackgroundModel["Service"]["ask"] = Effect.fn("BackgroundModel.ask")(
    function* (input) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError((error) => new BackgroundModelError({ message: error.message })),
      );
      const endpoint = settings.backgroundModelEndpoint.replace(/\/+$/, "");
      const model = settings.backgroundModel;
      const request = HttpClientRequest.post(`${endpoint}/chat/completions`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          messages: [{ role: "user", content: redact(input.prompt) }],
          temperature: 0,
          max_tokens: 1_500,
          response_format: {
            type: "json_schema",
            json_schema: { name: "reply", schema: toJsonSchemaObject(input.schema) },
          },
          chat_template_kwargs: { enable_thinking: false },
        }),
      );
      const [duration, value] = yield* Effect.gen(function* () {
        const response = yield* client.execute(request);
        if (response.status !== 200) {
          return yield* new BackgroundModelError({ message: `HTTP ${response.status}` });
        }
        const body = yield* HttpClientResponse.schemaBodyJson(Completion)(response);
        return yield* Schema.decodeEffect(fromLenientJson(input.schema))(
          extractJsonObject(body.choices[0]?.message.content ?? ""),
        );
      }).pipe(
        Effect.timeout(input.timeout),
        Effect.timed,
        Effect.mapError(
          (error) =>
            new BackgroundModelError({
              message: `Background model at ${endpoint}: ${error._tag === "BackgroundModelError" ? error.message : error._tag}. Start an OpenAI-compatible server there, or change it in Settings.`,
            }),
        ),
      );
      return { value, model, millis: Math.round(Duration.toMillis(duration)) };
    },
  );

  return BackgroundModel.of({ ask });
});

export const layer = Layer.effect(BackgroundModel, make).pipe(Layer.provide(FetchHttpClient.layer));
