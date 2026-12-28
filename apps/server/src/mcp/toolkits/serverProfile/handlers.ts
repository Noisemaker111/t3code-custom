import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../../../config.ts";
import { profileServer } from "../../../observability/ServerProfile.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ServerProfileToolkit } from "./tools.ts";

const TRACE_MS = 10 * 60 * 1000;

export const layer = McpToolAccess.toLayer(ServerProfileToolkit, {
  t3_server_profile: McpToolAccess.reads(({ seconds = 12 }) =>
    Effect.gen(function* () {
      const { serverTracePath, traceMaxFiles } = yield* ServerConfig.ServerConfig;
      const context = yield* Effect.context<never>();
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const older = Array.from(
        { length: traceMaxFiles },
        (_, at) => `${serverTracePath}.${at + 1}`,
      );
      const text = yield* Effect.tryPromise({
        try: () =>
          profileServer({
            seconds,
            traceFiles: [serverTracePath, ...older],
            since: now - TRACE_MS,
            wait: (ms) => Effect.runPromiseWith(context)(Effect.sleep(ms)),
          }),
        catch: (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: error instanceof Error ? error.message : String(error),
          }),
      });
      return { text };
    }),
  ),
});
