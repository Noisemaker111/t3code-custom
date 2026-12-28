import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ServerProfileTool = Tool.make("t3_server_profile", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, ServerConfig.ServerConfig],
  description:
    "Profile the T3 server that runs this chat, for work on T3's own speed: its processor use over some seconds, which functions and callers it goes to, how long saving an event took lately, and which traced operations run most. Profiling costs the server a few percent while it lasts.",
  parameters: Schema.Struct({
    seconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })).annotate({
        description: "Default 12.",
      }),
    ),
  }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ServerProfileToolkit = Toolkit.make(ServerProfileTool);
