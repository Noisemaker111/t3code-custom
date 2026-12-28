// oxlint-disable effecttsgo/node-builtin-import -- starts plain Node servers and writes a program for agents.
/**
 * Starts this machine's gateway and decides where its watched reads come from: the watcher here when
 * this server holds the GitHub App, else the linked server that does. There is no third way.
 */
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { type BoxGateway, HUB_PORT, startBoxGateway } from "../instabox/BoxGateway.ts";
import { gitHubAppToken, hasGitHubApp } from "./GitHubAppToken.ts";
import { linkedReads } from "./GitHubLink.ts";
import { type GitHubRead, GitHubWatcher } from "./GitHubWatcher.ts";
import { writeHostGh } from "./hostGh.ts";

/** Read by `mergeProviderInstanceEnvironment`, which puts it first in every agent's PATH. */
const AGENT_PATH = "T3CODE_AGENT_PATH";

export class GitHubGatewayError extends Schema.TaggedError<GitHubGatewayError>()(
  "GitHubGatewayError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    const why = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `T3's GitHub watcher cannot answer: its gateway did not start on this machine: ${why.split("\n")[0]}`;
  }
}

/** True when the gateway did not start. */
export const isGatewayError = Schema.is(GitHubGatewayError);

export class GitHubGateway extends Context.Service<
  GitHubGateway,
  {
    /** Boxes need it; without it this machine's agents are told why instead of being answered. */
    readonly gateway: BoxGateway | GitHubGatewayError;
    /** Runs, checks and pull requests, from the one watcher. */
    readonly read: GitHubRead;
    /** The watcher itself, where this server is the one that holds the App. */
    readonly watcher: GitHubWatcher | null;
    /** How a server that holds the App answers this one. */
    readonly link: ReturnType<typeof linkedReads>;
  }
>()("t3/github/GitHubGateway") {}

export const layer = Layer.effect(
  GitHubGateway,
  Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const windows = (yield* HostProcess.Platform) === "win32";
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const link = linkedReads();
    const watcher = hasGitHubApp(home) ? new GitHubWatcher(gitHubAppToken(home)) : null;
    const read = watcher?.read ?? link.read;
    const folder = NodePath.join(stateDir, "agent-programs");
    const path = environment.PATH ?? environment.Path ?? "";
    const gateway = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          startBoxGateway({
            stateDir: NodePath.join(stateDir, "boxes", "gateway"),
            home,
            hubPort: HUB_PORT,
            watched: read,
            windows,
            path,
          }),
        catch: (cause) => new GitHubGatewayError({ cause }),
      }),
      (opened) => Effect.sync(opened.close),
    ).pipe(
      Effect.catch((error) => Effect.logError(error.message, { error }).pipe(Effect.as(error))),
    );
    const wrote = writeHostGh({
      folder,
      path,
      through: isGatewayError(gateway) ? gateway.message : gateway,
      windows,
    });
    if (wrote) environment[AGENT_PATH] = folder;
    yield* Effect.logInfo("GitHub watcher", {
      reads: watcher === null ? "through a linked server" : "with this server's GitHub App",
      agentsHaveGh: wrote,
    });
    return { gateway, read, watcher, link };
  }),
);
