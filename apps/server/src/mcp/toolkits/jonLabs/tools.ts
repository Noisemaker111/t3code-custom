import { JonLabFeatureId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
  ],
};

const JonLabState = Schema.Struct({
  id: JonLabFeatureId,
  title: Schema.String,
  description: Schema.String,
  offDescription: Schema.String,
  enabled: Schema.Boolean,
  defaultEnabled: Schema.Boolean,
});

const JonLabListTool = Tool.make("t3_jon_lab_list", {
  ...shared,
  description:
    "List Jon's Labs features of this T3 fork with what each one does, what turning it off stops, and whether it is currently on. Call this before `t3_jon_lab_set`, and whenever the user asks what a Jon feature is or whether it is on.",
  parameters: Schema.Struct({}),
  success: Schema.Struct({
    features: Schema.Array(JonLabState),
    guide: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const JonLabSetTool = Tool.make("t3_jon_lab_set", {
  ...shared,
  description:
    "Turn Jon's Labs features on or off, only when the user asks. Each change names a feature `id` from `t3_jon_lab_list` and its new `enabled` state; the result reports every feature's state afterwards. Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    changes: Schema.Array(
      Schema.Struct({
        id: JonLabFeatureId.annotate({
          description: "A Jon Lab feature id, as returned by `t3_jon_lab_list`.",
        }),
        enabled: Schema.Boolean.annotate({
          description: "True to turn the feature on, false to turn it off.",
        }),
      }),
    ).annotate({
      description: "One or more features to switch, applied together as one settings save.",
    }),
  }),
  success: Schema.Struct({
    features: Schema.Array(JonLabState),
  }),
}).annotate(Tool.Destructive, true);

export const JonLabsToolkit = Toolkit.make(JonLabListTool, JonLabSetTool);
