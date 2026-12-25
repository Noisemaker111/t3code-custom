// What a settled turn shows while folded. Run: node --test apps/web/src/components/chat/turnFold.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { createServer } from "vite";

import { ANSWER, NOTES, turnItems } from "./turnFold.fixture.mjs";

const root = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
let server;
let logic;
let summary;
let entries;
let mSource;

NodeTest.before(async () => {
  // Vite resolves the app's aliases and extensionless imports, which Node cannot.
  server = await createServer({
    configFile: false,
    root,
    logLevel: "error",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    resolve: { tsconfigPaths: true },
    ssr: { resolve: { conditions: ["browser", "module", "import", "development"] } },
  });
  await server.ssrLoadModule("/test/i18n.ts");
  ({ mSource } = await server.ssrLoadModule("gt-react"));
  logic = await server.ssrLoadModule("/src/components/chat/MessagesTimeline.logic.ts");
  summary = await server.ssrLoadModule("@t3tools/client-runtime/turn-fold-replies");
  const session = await server.ssrLoadModule("/src/session-logic.ts");
  entries = session.deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: turnItems(),
    optimisticMessages: [],
  });
});

NodeTest.after(() => server.close());

const rowsFor = (overrides) =>
  logic.deriveMessagesTimelineRows({
    timelineEntries: entries,
    isWorking: false,
    latestRun: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...overrides,
  });

const replies = (rows) =>
  rows.filter((row) => row.kind === "message" && row.message.role === "assistant");

NodeTest.test("notes stay visible in order above the answer, quieter than it", () => {
  const shown = replies(rowsFor());
  NodeAssert.deepEqual(
    shown.map((row) => row.message.text),
    [...NOTES, ANSWER],
  );
  NodeAssert.deepEqual(
    shown.map((row) => row.note === true),
    [true, true, true, true, true, false],
  );
});

NodeTest.test("the fold names what it hides, trouble first", () => {
  const fold = rowsFor().find((row) => row.kind === "turn-fold");
  const { problems, counts } = summary.describeTurnFold(
    logic.tallyTimelineEntries(fold.contents),
    mSource,
  );
  NodeAssert.deepEqual(problems, ["1 command failed", "1 command refused"]);
  NodeAssert.deepEqual(counts, ["3 messages sent", "1 worker started", "22 commands"]);
});

NodeTest.test("zero counts are left out", () => {
  NodeAssert.deepEqual(summary.describeTurnFold(summary.tallyTurnFold([]), mSource), {
    problems: [],
    counts: [],
  });
});

NodeTest.test("zen still shows only the answer and no fold", () => {
  const rows = rowsFor({ toolCallVisibility: "zen" });
  NodeAssert.deepEqual(
    replies(rows).map((row) => row.message.text),
    [ANSWER],
  );
  NodeAssert.equal(
    rows.some((row) => row.kind === "turn-fold"),
    false,
  );
});
