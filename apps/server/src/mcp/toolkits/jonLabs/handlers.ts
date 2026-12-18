import {
  isJonLabEnabled,
  JON_LAB_FEATURES,
  JON_LABS_GUIDE,
  OrchestratorMcpFailure,
  withJonLabEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import { unavailable } from "../../threadAccess.ts";
import { JonLabsToolkit } from "./tools.ts";

const state = (settings: ServerSettings) =>
  JON_LAB_FEATURES.map((feature) => ({
    id: feature.id,
    title: feature.title,
    description: feature.description,
    offDescription: feature.offDescription,
    enabled: isJonLabEnabled(settings.jonLabsEnabled, feature.id),
    defaultEnabled: feature.defaultEnabled,
  }));

export const layer = McpToolAccess.toLayer(JonLabsToolkit, {
  t3_jon_lab_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return { features: state(current), guide: JON_LABS_GUIDE };
    }),
  ),
  t3_jon_lab_set: McpToolAccess.writesEnvironment(({ changes }, check) =>
    Effect.gen(function* () {
      if (changes.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give at least one change: a feature `id` from `t3_jon_lab_list` and `enabled`.",
        });
      }
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const settings = yield* Settings.ServerSettingsService;
      const set = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        let next = current.jonLabsEnabled;
        for (const change of changes) {
          next = withJonLabEnabled(next, change.id, change.enabled);
        }
        const saved = yield* settings
          .updateSettings({ jonLabsEnabled: next })
          .pipe(Effect.mapError(unavailable));
        return { features: state(saved) };
      });
      return yield* scope.thread === undefined
        ? set
        : executor.withLock(scope.thread.threadId, set);
    }),
  ),
});
