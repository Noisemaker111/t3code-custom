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
import { reviveLocalBackgroundModel } from "./LocalModelLauncher.ts";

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

export interface BackgroundRecallEntry {
  readonly id: number;
  readonly text: string;
}

/** A message from earlier in this thread, or from another, that the task points back to. */
const RecalledHistory = Schema.Struct({
  key: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  role: Schema.String,
  date: Schema.String,
  text: Schema.String,
});

/** A tool, documented feature or commit the projects on disk already have. */
const RecalledTool = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  path: Schema.String,
  text: Schema.String,
});

export interface BackgroundRecall {
  /** Saved notes the task needs. */
  readonly ids: ReadonlyArray<number>;
  readonly history: ReadonlyArray<typeof RecalledHistory.Type>;
  readonly tools: ReadonlyArray<typeof RecalledTool.Type>;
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
    /** Fast native-precision vector + cross-encoder recall (`POST /v1/memory/recall`). */
    readonly recall: (input: {
      /** Whose context to leave out of the history search. */
      readonly threadId: string;
      readonly project: string;
      readonly task: string;
      readonly entries: ReadonlyArray<BackgroundRecallEntry>;
      readonly maxResults: number;
      readonly timeout: Duration.Input;
    }) => Effect.Effect<BackgroundReply<BackgroundRecall>, BackgroundModelError>;
    /** Two-stage post-settle review over a distilled thread digest (`POST /v1/thread/review`). */
    readonly review: <S extends Schema.Top>(input: {
      readonly project: string;
      readonly digest: string;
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

const RecallResponse = Schema.Struct({
  ids: Schema.Array(Schema.Number),
  // A server started without T3's database searches the notes alone.
  history: Schema.optionalKey(Schema.Array(RecalledHistory)),
  tools: Schema.optionalKey(Schema.Array(RecalledTool)),
  model: Schema.optionalKey(Schema.String),
  millis: Schema.optionalKey(Schema.Number),
});

const ReviewMeta = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  millis: Schema.optionalKey(Schema.Number),
});

const decodeReviewMeta = Schema.decodeEffect(fromLenientJson(ReviewMeta));

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const client = yield* HttpClient.HttpClient;

  const readEndpoint = settingsService.getSettings.pipe(
    Effect.map((settings) => ({
      endpoint: settings.backgroundModelEndpoint.replace(/\/+$/, ""),
      model: settings.backgroundModel,
    })),
    Effect.mapError((error) => new BackgroundModelError({ message: error.message })),
  );

  const wrapError =
    (endpoint: string) =>
    <A, E extends { readonly _tag: string; readonly message?: string }, R>(
      effect: Effect.Effect<A, E, R>,
    ) =>
      effect.pipe(
        // Nothing answered: the local server may have stopped or hung.
        Effect.tapError((error) =>
          error._tag === "HttpClientError" || error._tag === "TimeoutError"
            ? reviveLocalBackgroundModel
            : Effect.void,
        ),
        Effect.mapError(
          (error) =>
            new BackgroundModelError({
              message: `Background model at ${endpoint}: ${error._tag === "BackgroundModelError" ? (error.message ?? error._tag) : error._tag}. Start the local background model server there, or change it in Settings.`,
            }),
        ),
      );

  const ask: BackgroundModel["Service"]["ask"] = Effect.fn("BackgroundModel.ask")(
    function* (input) {
      const { endpoint, model } = yield* readEndpoint;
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
      }).pipe(Effect.timeout(input.timeout), Effect.timed, wrapError(endpoint));
      return { value, model, millis: Math.round(Duration.toMillis(duration)) };
    },
  );

  const recall: BackgroundModel["Service"]["recall"] = Effect.fn("BackgroundModel.recall")(
    function* (input) {
      const { endpoint, model } = yield* readEndpoint;
      const request = HttpClientRequest.post(`${endpoint}/memory/recall`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          threadId: input.threadId,
          project: input.project,
          task: redact(input.task),
          entries: input.entries.map((entry) => ({ id: entry.id, text: redact(entry.text) })),
          maxResults: input.maxResults,
        }),
      );
      const [duration, body] = yield* Effect.gen(function* () {
        const response = yield* client.execute(request);
        if (response.status !== 200) {
          return yield* new BackgroundModelError({ message: `HTTP ${response.status}` });
        }
        return yield* HttpClientResponse.schemaBodyJson(RecallResponse)(response);
      }).pipe(Effect.timeout(input.timeout), Effect.timed, wrapError(endpoint));
      return {
        value: {
          ids: body.ids,
          history: (body.history ?? []).map((found) => ({ ...found, text: redact(found.text) })),
          tools: (body.tools ?? []).map((found) => ({ ...found, text: redact(found.text) })),
        },
        model: body.model ?? model,
        millis: body.millis ?? Math.round(Duration.toMillis(duration)),
      };
    },
  );

  const review: BackgroundModel["Service"]["review"] = Effect.fn("BackgroundModel.review")(
    function* (input) {
      const { endpoint, model } = yield* readEndpoint;
      const request = HttpClientRequest.post(`${endpoint}/thread/review`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          project: input.project,
          digest: redact(input.digest),
        }),
      );
      const [duration, result] = yield* Effect.gen(function* () {
        const response = yield* client.execute(request);
        if (response.status !== 200) {
          return yield* new BackgroundModelError({ message: `HTTP ${response.status}` });
        }
        const rawText = yield* response.text;
        const jsonObject = extractJsonObject(rawText);
        const value = yield* Schema.decodeEffect(fromLenientJson(input.schema))(jsonObject);
        const meta = yield* decodeReviewMeta(jsonObject).pipe(
          Effect.orElseSucceed(() => ({ model: undefined, millis: undefined })),
        );
        return { value, meta };
      }).pipe(Effect.timeout(input.timeout), Effect.timed, wrapError(endpoint));
      return {
        value: result.value,
        model: result.meta.model ?? model,
        millis: result.meta.millis ?? Math.round(Duration.toMillis(duration)),
      };
    },
  );

  return BackgroundModel.of({ ask, recall, review });
});

export const layer = Layer.effect(BackgroundModel, make).pipe(Layer.provide(FetchHttpClient.layer));
