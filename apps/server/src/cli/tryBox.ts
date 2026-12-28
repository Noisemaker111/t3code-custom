// oxlint-disable effecttsgo/node-builtin-import -- a small folder of its own on this server.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import * as GitHubGateway from "../github/GitHubGateway.ts";
import { BoxTrialError, deleteBox, oneBoxOnly, tryBox } from "../instabox/BoxTrial.ts";
import { type InstaBoxClient, loadInstaBoxApiKey } from "../instabox/InstaBoxClient.ts";
import * as InstaBoxThreadManager from "../instabox/InstaBoxThreadManager.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";

/** Run by `scripts/t3_remote.py` for every release, before anything is switched. */
export const tryBoxCommand = Command.make("__try-box", {
  /** The live server's state, read for the box time it has spent. */
  live: Flag.String("live"),
  /** Where trials keep their own state; one that was cut off left its box's name here. */
  folder: Flag.String("folder"),
}).pipe(
  Command.unlisted,
  Command.withHandler(
    Effect.fn("tryBox")(function* ({ live, folder }) {
      const env = yield* HostProcess.Environment;
      const noKey = env.T3CODE_INSTABOX !== "0" && loadInstaBoxApiKey(env) === null;
      if (noKey && NodeFS.existsSync(NodePath.join(live, "instabox-threads.json"))) {
        return yield* new BoxTrialError({
          detail:
            "NOT TRIED: this server's chats run in InstaBoxes, but no InstaBox key was found, so nothing is known about this build.",
        });
      }
      if (noKey || env.T3CODE_INSTABOX === "0") {
        return yield* Console.log("NOT TRIED: this server runs no chats in InstaBoxes");
      }
      const from = yield* Clock.currentTimeMillis;
      const own = NodePath.join(folder, String(process.pid));
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(own) }, logLevel);
      InstaBoxThreadManager.writeRuns(config.stateDir, InstaBoxThreadManager.readRuns(live));
      let account: InstaBoxClient | undefined;
      const layer = InstaBoxThreadManager.layerTrial((client) => {
        account = client;
        return oneBoxOnly(client, own);
      }).pipe(Layer.provide(GitHubGateway.layer), Layer.provide(ServerConfig.layer(config)));
      yield* Effect.gen(function* () {
        const manager = yield* InstaBoxThreadManager.InstaBoxThreadManager;
        const client = account!;
        for (const name of NodeFS.readdirSync(folder)) {
          if (isProcessAlive(Number(name))) continue;
          yield* deleteBox(client, NodePath.join(folder, name));
          NodeFS.rmSync(NodePath.join(folder, name), { recursive: true });
        }
        yield* tryBox(manager, own, env).pipe(Effect.onExit(() => deleteBox(client, own)));
      }).pipe(Effect.provide(layer));
      NodeFS.rmSync(own, { recursive: true });
      const seconds = Math.round(((yield* Clock.currentTimeMillis) - from) / 1000);
      yield* Console.log(`Tried on a real InstaBox in ${seconds} s; that box is deleted again`);
    }),
  ),
);
