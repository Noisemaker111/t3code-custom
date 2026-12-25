// One settled turn as the server projects it: notes on the way, messages to other
// chats, a worker, a failed and a refused command, then the answer.
import * as DateTime from "effect/DateTime";

const START = 1_750_000_000_000;
export const RUN_ID = "run-1";

export const NOTES = [
  "The login page is failing because the saved session expires early. Checking the server next.",
  "Found it: the server writes the expiry in seconds and the page reads it as milliseconds.",
  "I told the other three chats to hold their changes to sign-in until this lands.",
  "Correction: the phone app has the same bug. I said it was web only, which was wrong.",
  "The cleanup command was refused, so the old test accounts are still there.",
];
export const ANSWER =
  "Sign-in now stays signed in, on web and phone.\n\nI left the old test accounts in place.";

export function turnItems() {
  const rows = [];
  const push = (type, fields) => {
    const ordinal = rows.length + 1;
    const id = `item-${ordinal}`;
    const at = DateTime.makeUnsafe(START + ordinal * 3_800);
    rows.push({
      position: ordinal,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: id,
      item: {
        id,
        threadId: "thread-1",
        runId: RUN_ID,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type,
        ...fields,
      },
    });
  };
  const note = (index) =>
    push("assistant_message", {
      messageId: `note-${index}`,
      text: NOTES[index],
      streaming: false,
    });
  const commands = (count) => {
    for (let index = 0; index < count; index += 1) {
      push("command_execution", { input: "git status", output: "clean", exitCode: 0 });
    }
  };
  const send = (to) =>
    push("dynamic_tool", {
      toolName: "mcp__t3-code__t3_thread_send",
      input: { threadId: to, message: "Hold sign-in changes until mine lands." },
      output: "{}",
    });

  push("user_message", {
    messageId: "prompt",
    text: "People keep getting signed out. Fix it.",
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
  });
  commands(6);
  note(0);
  commands(5);
  push("command_execution", {
    status: "failed",
    input: "npm run check",
    output: "1 problem",
    exitCode: 1,
  });
  note(1);
  send("thread-web");
  send("thread-phone");
  send("thread-server");
  note(2);
  push("dynamic_tool", {
    toolName: "mcp__t3-code__delegate_task",
    input: { title: "Check the phone app", task: "Reproduce the early sign-out on the phone app." },
    output: "{}",
  });
  commands(4);
  note(3);
  commands(5);
  push("command_execution", {
    status: "cancelled",
    toolNonExecutionKind: "declined",
    input: "node scripts/remove-test-accounts.mjs",
    output: "",
  });
  note(4);
  push("assistant_message", { messageId: "answer", text: ANSWER, streaming: false });
  return rows;
}
