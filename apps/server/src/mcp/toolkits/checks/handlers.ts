import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { askChecks, CheckAskError } from "../../../checks/askChecks.ts";
import { openChecks } from "../../../checks/ChecksHttp.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChecksToolkit } from "./tools.ts";

/** A whole log can be megabytes; its end is where a failure is. */
const MOST = 40_000;

const wordsOf = (ask: string) =>
  [...ask.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");

export const layer = McpToolAccess.toLayer(ChecksToolkit, {
  t3_checks: McpToolAccess.reads(({ ask }) =>
    Effect.gen(function* () {
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const text = yield* Effect.tryPromise({
        try: () => askChecks(openChecks(baseDir), wordsOf(ask)),
        catch: (error) =>
          new OrchestratorMcpFailure({
            code: error instanceof CheckAskError ? "invalid_request" : "orchestration_error",
            message: error instanceof Error ? error.message : String(error),
          }),
      });
      return {
        text:
          text.length > MOST
            ? `(the last ${MOST} of ${text.length} characters)\n${text.slice(-MOST)}`
            : text,
      };
    }),
  ),
});
