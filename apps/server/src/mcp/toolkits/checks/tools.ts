import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { CHECKS_HELP } from "../../../checks/askChecks.ts";
import * as ServerConfig from "../../../config.ts";
import * as GitHubGateway from "../../../github/GitHubGateway.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ChecksTool = Tool.make("t3_checks", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ServerConfig.ServerConfig,
    GitHubGateway.GitHubGateway,
  ],
  description: `Every GitHub check run of every project of this T3's owner: each product's newest score, which runs passed or failed, how long they took and where the time went, with logs. Ask here instead of polling GitHub. It takes the words of the \`checks\` command:\n\n${CHECKS_HELP}`,
  parameters: Schema.Struct({
    ask: Schema.String.annotate({
      description:
        'What to answer, such as "scores", "--repo OpenARK --state fail", "show 52146784211" or "log 52146784211 1.6". Quote words that belong together.',
    }),
  }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ChecksToolkit = Toolkit.make(ChecksTool);
