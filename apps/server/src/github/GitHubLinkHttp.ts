/** The two ends of GitHubLink.ts in T3's server: a machine's routes, and the server that answers them. */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { admitLinkSession } from "../peer/linkThreadHttp.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as GitHubGateway from "./GitHubGateway.ts";
import { answerLinked, GITHUB_LINK_ROUTE } from "./GitHubLink.ts";
import { type GitHubRead, isWatched } from "./GitHubWatcher.ts";

const LinkAnswer = Schema.Union([
  Schema.Struct({ id: Schema.String, error: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    status: Schema.Number,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.String,
  }),
]);

class LinkedReadsEnded extends Schema.TaggedError<LinkedReadsEnded>()("LinkedReadsEnded", {
  cause: Schema.Defect(),
}) {}

const questions = HttpRouter.add(
  "GET",
  GITHUB_LINK_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const { link } = yield* GitHubGateway.GitHubGateway;
    const lines = Stream.callback<string>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => link.connect((text) => Queue.offerUnsafe(queue, text))),
        (end) => Effect.sync(end),
      ).pipe(Effect.andThen(Effect.never)),
    );
    return HttpServerResponse.stream(
      lines.pipe(Stream.interruptWhen(admitted.revoked), Stream.encodeText),
      {
        contentType: "application/x-ndjson",
        headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
      },
    );
  }),
);

const answers = HttpRouter.add(
  "POST",
  GITHUB_LINK_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const { link } = yield* GitHubGateway.GitHubGateway;
    const answer = yield* HttpServerRequest.schemaBodyJson(LinkAnswer).pipe(Effect.option);
    if (answer._tag === "None") return HttpServerResponse.empty({ status: 400 });
    link.answer(answer.value);
    return HttpServerResponse.empty({ status: 204 });
  }),
);

/** The server that holds the App answers every machine it is linked to with full access. */
const answerMachines = Layer.effectDiscard(
  Effect.gen(function* () {
    const { watcher } = yield* GitHubGateway.GitHubGateway;
    if (watcher === null) return;
    const links = yield* PeerLinks.PeerLinks;
    const read: GitHubRead = async (path, accept, within) => {
      if (!isWatched("GET", path)) throw new Error("that is not something the watcher reads");
      return watcher.read(path, accept, within);
    };
    const answering = new Set<string>();
    const answerOne = Effect.fn("GitHubLinkHttp.answerOne")(function* (
      environmentId: PeerLinks.ResolvedPeerLink["link"]["environmentId"],
    ) {
      const peer = yield* links.resolve(environmentId);
      if (peer.link.access !== "full-access") return;
      yield* Effect.tryPromise({
        try: (stop) => answerLinked(peer, read, stop),
        catch: (cause) => new LinkedReadsEnded({ cause }),
      });
    });
    yield* links.names.pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter(({ environmentId }) => !answering.has(environmentId)),
          ({ environmentId, label }) => {
            answering.add(environmentId);
            return answerOne(environmentId).pipe(
              Effect.catch((error) =>
                Effect.logDebug("Not answering a linked machine's GitHub reads", { label, error }),
              ),
              Effect.ensuring(Effect.sync(() => answering.delete(environmentId))),
              Effect.forkScoped,
            );
          },
          { discard: true },
        ),
      ),
      Effect.catch((error) => Effect.logWarning("Could not list linked machines", { error })),
      Effect.repeat(Schedule.spaced(Duration.seconds(5))),
      Effect.forkScoped,
    );
  }),
);

export const layer = Layer.mergeAll(questions, answers, answerMachines);
