// Bundle from apps/server with the same dependencies as the T3 thread CLI.
// Its scoped local MCP session is revoked when the command returns.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { Command } from "effect/cli";
import { withThreadTools } from "./src/cli/thread.ts";

const result = Schema.Struct({
  features: Schema.Array(Schema.Struct({ id: Schema.String, enabled: Schema.Boolean })),
});
const desired = JSON.parse(process.argv[2] ?? "{}");
const cmd = Command.make("labs", {}, () =>
  withThreadTools(
    {
      baseDir: Option.some(process.env.T3CODE_HOME),
      json: true,
      clientLabel: "Customize Labs sync",
    },
    Effect.fn("sync")(function* (tools) {
      const current = yield* tools.call("t3_jon_lab_list", {}, result);
      const changes = current.features
        .filter((f) => typeof desired[f.id] === "boolean" && desired[f.id] !== f.enabled)
        .map((f) => ({ id: f.id, enabled: desired[f.id] }));
      const saved = changes.length
        ? yield* tools.call("t3_jon_lab_set", { changes }, result)
        : current;
      console.log(JSON.stringify(Object.fromEntries(saved.features.map((f) => [f.id, f.enabled]))));
    }),
  ),
);
await Effect.runPromise(
  Command.runWith(cmd, { version: "1" })([]).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);
