// Runs nobody typed show as one line; a person's messages and their answers stay whole.
// Run: node --test apps/web/src/components/chat/quietExchanges.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import * as DateTime from "effect/DateTime";
import { createServer } from "vite";

const root = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
let server;
let logic;
let session;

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
  logic = await server.ssrLoadModule("/src/components/chat/MessagesTimeline.logic.ts");
  session = await server.ssrLoadModule("/src/session-logic.ts");
});

NodeTest.after(() => server.close());

/** A thread built from `[runId, type, fields]` rows, as the server projects them. */
function timeline(rows) {
  return session.deriveTimelineEntriesFromVisibleTurnItems({
    optimisticMessages: [],
    visibleTurnItems: rows.map(([runId, type, fields], index) => {
      const id = `item-${index}`;
      const at = DateTime.makeUnsafe(1_750_000_000_000 + index * 1_000);
      return {
        position: index,
        visibility: "local",
        sourceThreadId: "thread-1",
        sourceItemId: id,
        item: {
          id,
          threadId: "thread-1",
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index + 1,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type,
          ...fields,
        },
      };
    }),
  });
}

const prompt = (runId, text, createdBy, creationSource, inputIntent = "turn_start") => [
  runId,
  "user_message",
  { messageId: text, text, attachments: [], inputIntent, createdBy, creationSource },
];
const typed = (runId, text, intent) => prompt(runId, text, "user", "web", intent);
const worker = (runId, text, intent) => prompt(runId, text, "agent", "mcp", intent);
const reply = (runId, text) => [
  runId,
  "assistant_message",
  { messageId: `${runId}:${text}`, text, streaming: false },
];

const shown = (rows, overrides) =>
  logic
    .deriveMessagesTimelineRows({
      timelineEntries: timeline(rows),
      isWorking: false,
      latestRun: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      ...overrides,
    })
    .flatMap((row) => {
      if (row.kind === "quiet-exchange") return [`line: ${row.line}`];
      return row.kind === "message" ? [row.message.text] : [];
    });

NodeTest.test("worker and notice exchanges become one line each, typed ones stay whole", () => {
  NodeAssert.deepEqual(
    shown([
      typed("run-1", "Where are we?"),
      reply("run-1", "Two of three are done."),
      worker("run-2", "PR merged."),
      reply("run-2", "## Merged it\n\nNothing needs you."),
      prompt("run-3", "Digest", "user", "server"),
      reply("run-3", "- Handled **both** items."),
    ]),
    ["Where are we?", "Two of three are done.", "line: Merged it", "line: Handled both items."],
  );
});

NodeTest.test("a message typed into a worker's run keeps the whole run on screen", () => {
  const rows = [
    worker("run-1", "All eight are open."),
    typed("run-1", "Why so slow?", "steer"),
    reply("run-1", "All 8 are live. The signer was the hold-up."),
  ];
  NodeAssert.deepEqual(shown(rows), [
    "All eight are open.",
    "Why so slow?",
    "All 8 are live. The signer was the hold-up.",
  ]);
});

NodeTest.test("a question to the person stays open until they type again", () => {
  const rows = [
    worker("run-1", "Ready."),
    reply("run-1", "Should I reset main?"),
  ];
  NodeAssert.deepEqual(shown(rows), ["Ready.", "Should I reset main?"]);
  NodeAssert.deepEqual(shown([...rows, typed("run-2", "Yes"), reply("run-2", "Done.")]), [
    "line: Should I reset main?",
    "Yes",
    "Done.",
  ]);
});

NodeTest.test("a pending request and a failed run are never made one line", () => {
  const rows = [worker("run-1", "Sign in."), reply("run-1", "I need the code.")];
  const pending = [
    "run-1",
    "user_input_request",
    { status: "waiting", requestId: "request-1", questions: [] },
  ];
  NodeAssert.deepEqual(shown([...rows, pending]), ["Sign in.", "I need the code."]);
  NodeAssert.deepEqual(
    shown(rows, { latestRun: { runId: "run-1", status: "failed", startedAt: null, completedAt: null } }),
    ["Sign in.", "I need the code."],
  );
});

NodeTest.test("the run that answers a typed message cut off by a restart stays whole", () => {
  const rows = [
    typed("run-1", "Fix sign-in."),
    [
      "run-2",
      "notification",
      { source: { kind: "system" }, outcome: "updated", summary: "Resumed thread" },
    ],
    reply("run-2", "Sign-in is fixed."),
  ];
  NodeAssert.ok(shown(rows).includes("Sign-in is fixed."));
});

NodeTest.test("opening a line shows the exchange in full", () => {
  NodeAssert.deepEqual(
    shown([worker("run-1", "PR merged."), reply("run-1", "Merged it.")], {
      expandedRunIds: new Set(["exchange:run-1"]),
    }),
    ["line: Merged it.", "PR merged.", "Merged it."],
  );
});
