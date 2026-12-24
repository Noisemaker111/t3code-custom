// Turns a thread's items into the text a review reads: every prompt, thought, command, tool call
// and reply, in order. Long bodies keep their start and end; no item is left out.
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

// About 2,000 tokens, which a CPU model reads in seconds.
const CHUNK_CHARS = 8_000;
/** Compact single-pass high-signal digest (~900 tokens) for local post-settle classification. */
const DIGEST_CHARS = 3_800;

const WRAPPER_TAG =
  /<(?:t3_code_instructions|PRIOR_THREAD_FINDINGS|context-hints|memory-recall|SYSTEM_MESSAGE)[^>]*>[\s\S]*?<\/(?:t3_code_instructions|PRIOR_THREAD_FINDINGS|context-hints|memory-recall|SYSTEM_MESSAGE)>/gi;
const USER_REQUEST_TAG = /<\/?user_request>/gi;

/** Errors end their output and requests open their text, so both ends stay. */
const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.floor(max / 3))} […] ${text.slice(-Math.ceil((max * 2) / 3))}`;

const json = (value: unknown) =>
  typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? "");

const isHuman = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" && item.createdBy === "user";

const cleanUserText = (text: string) =>
  text
    .replace(WRAPPER_TAG, "")
    .replace(USER_REQUEST_TAG, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const isFailedCommand = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) =>
  (item.exitCode !== undefined && item.exitCode !== 0) ||
  item.status === "failed" ||
  item.outputIndicatesFailure === true;

function describe(item: OrchestrationV2TurnItem): string | undefined {
  switch (item.type) {
    case "user_message":
      return `${isHuman(item) ? "USER" : "PROMPT FROM AN AGENT"}: ${clip(item.text, 6_000)}`;
    case "reasoning":
      return item.text === "" ? undefined : `THOUGHT: ${clip(item.text, 900)}`;
    case "assistant_message":
      return `AGENT: ${clip(item.text, 2_500)}`;
    case "proposed_plan":
      return `PLAN: ${clip(item.markdown, 1_200)}`;
    case "todo_list":
      return `TODO: ${clip(item.steps.map((step) => `${step.status} ${step.text}`).join("; "), 600)}`;
    case "command_execution": {
      const failed =
        (item.exitCode !== undefined && item.exitCode !== 0) ||
        item.status === "failed" ||
        item.outputIndicatesFailure === true;
      return `$ ${clip(item.input, 400)}${failed ? ` (FAILED${item.exitCode === undefined ? "" : `, exit ${item.exitCode}`})` : ""}\n${clip(item.output ?? "", failed ? 1_200 : 240)}`;
    }
    case "dynamic_tool": {
      const failed = item.status === "failed";
      return `TOOL ${item.toolName ?? "tool"}${failed ? " (FAILED)" : ""} ${clip(json(item.input), 300)}\n${clip(json(item.output), failed ? 1_200 : 240)}`;
    }
    case "file_change":
      return `EDIT${item.status === "failed" ? " (FAILED)" : ""} ${item.fileName}`;
    case "file_search":
      return `SEARCH ${clip(item.pattern ?? "", 200)}`;
    case "web_search":
      return `WEB SEARCH ${clip((item.patterns ?? []).join(", "), 200)}`;
    case "user_input_request":
      return `ASKED USER: ${clip(json(item.questions), 600)}${item.questionAnswer === undefined ? "" : `\nUSER ANSWERED: ${clip(json(item.questionAnswer), 1_200)}`}`;
    case "approval_request":
      return `APPROVAL ${item.status}: ${clip(item.prompt ?? item.reason ?? "", 300)}`;
    case "subagent":
      return `SUBAGENT: ${clip(item.prompt, 600)}\nRESULT: ${clip(item.result ?? "", 900)}`;
    case "error":
      return `ERROR: ${clip(item.failure.message, 900)}`;
    case "system_notice":
      return `NOTICE: ${clip(item.message, 400)}`;
    case "run_interrupt_request":
      return `INTERRUPTED: ${clip(item.message, 300)}`;
    default:
      return undefined;
  }
}

export interface TranscriptChunk {
  readonly text: string;
  /** The last item this chunk covers, where the cursor moves once it is reviewed. */
  readonly lastOrdinal: number;
  /** What the person themself wrote, which alone can state a standing rule. */
  readonly humanText: string;
  /** False when the agent did nothing, so there is nothing to learn. */
  readonly hasWork: boolean;
}

export function chunkTranscript(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  limit = CHUNK_CHARS,
): ReadonlyArray<TranscriptChunk> {
  const chunks: Array<TranscriptChunk> = [];
  let lines: Array<string> = [];
  let human: Array<string> = [];
  let size = 0;
  let lastOrdinal = -1;
  let hasWork = false;
  const flush = () => {
    if (lines.length === 0) return;
    chunks.push({ text: lines.join("\n"), lastOrdinal, humanText: human.join("\n"), hasWork });
    lines = [];
    human = [];
    size = 0;
    hasWork = false;
  };
  for (const item of items.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const described = describe(item);
    if (described === undefined) continue;
    const line = clip(described, limit);
    if (size + line.length > limit) flush();
    lines.push(line);
    size += line.length + 1;
    lastOrdinal = item.ordinal;
    if (item.type === "user_message" && isHuman(item)) human.push(item.text);
    if (item.type !== "user_message") hasWork = true;
  }
  flush();
  return chunks;
}

export interface DistilledTranscript {
  readonly digest: string;
  readonly lastOrdinal: number;
  readonly humanText: string;
  readonly hasWork: boolean;
}

/**
 * Stage 1 deterministic signal distiller (<10 ms): collapses an entire unreviewed thread slice
 * (even hundreds of tool calls) into ONE ~1-4k char digest preserving user messages/corrections,
 * failed commands/tools paired with their recovery step, errors/Q&A, edited files, and final reply.
 */
export function distillTranscript(input: {
  readonly project: string;
  readonly title?: string;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly maxChars?: number;
}): DistilledTranscript {
  const ordered = input.items.toSorted((a, b) => a.ordinal - b.ordinal);
  if (ordered.length === 0) {
    return { digest: "", lastOrdinal: -1, humanText: "", hasWork: false };
  }
  const limit = input.maxChars ?? DIGEST_CHARS;
  const sections: Array<string> = [
    `PROJECT: ${input.project}\nTHREAD: ${clip((input.title ?? "").trim(), 120)}`,
  ];
  const humanTexts: Array<string> = [];
  const userMsgs: Array<{ readonly label: string; readonly text: string }> = [];
  const friction: Array<string> = [];
  const seenFriction = new Set<string>();
  const editedFiles: Array<string> = [];
  const assistantMsgs: Array<string> = [];
  let hasWork = false;

  for (let index = 0; index < ordered.length; index++) {
    const item = ordered[index]!;
    if (item.type !== "user_message") hasWork = true;
    switch (item.type) {
      case "user_message": {
        const cleaned = cleanUserText(item.text);
        if (cleaned === "") break;
        const human = isHuman(item);
        if (human) humanTexts.push(cleaned);
        userMsgs.push({ label: human ? "USER" : "TASK", text: cleaned });
        break;
      }
      case "file_change": {
        if (item.fileName && !editedFiles.includes(item.fileName)) {
          editedFiles.push(item.fileName);
        }
        if (item.status === "failed") {
          friction.push(`EDIT FAILED: ${item.fileName}`);
        }
        break;
      }
      case "command_execution": {
        if (!isFailedCommand(item)) break;
        const sig = `${item.input.slice(0, 80)}::${String(item.exitCode ?? "?")}`;
        if (seenFriction.has(sig)) break;
        seenFriction.add(sig);
        let entry = `FAIL ($ ${clip(item.input.trim(), 180)}, exit=${String(item.exitCode ?? "?")}): ${clip((item.output ?? "").trim(), 320)}`;
        for (const next of ordered.slice(index + 1, index + 5)) {
          if (next.type === "command_execution" && !isFailedCommand(next)) {
            entry += `\n  -> RECOVERED: $ ${clip(next.input.trim(), 160)}`;
            break;
          }
          if (next.type === "file_change") {
            entry += `\n  -> EDITED: ${next.fileName}`;
            break;
          }
        }
        friction.push(entry);
        break;
      }
      case "dynamic_tool": {
        if (item.status !== "failed") break;
        friction.push(
          `TOOL FAIL (${item.toolName ?? "tool"}): ${clip(json(item.input), 120)} => ${clip(json(item.output), 260)}`,
        );
        break;
      }
      case "error": {
        const message = item.failure.message.trim();
        if (message !== "") friction.push(`ERROR: ${clip(message, 300)}`);
        break;
      }
      case "user_input_request": {
        friction.push(
          `Q&A: ${clip(json(item.questions), 200)} -> ${clip(json(item.questionAnswer), 240)}`,
        );
        break;
      }
      case "run_interrupt_request": {
        const message = item.message.trim();
        if (message !== "") friction.push(`INTERRUPTED: ${clip(message, 200)}`);
        break;
      }
      case "assistant_message": {
        const text = item.text.trim();
        if (text !== "") assistantMsgs.push(text);
        break;
      }
      default:
        break;
    }
  }

  if (userMsgs.length > 0) {
    const selected = [
      userMsgs[0]!,
      ...userMsgs
        .slice(1)
        .filter((m) => m.label === "USER")
        .slice(-4),
    ];
    for (const msg of selected) {
      sections.push(`${msg.label}: ${clip(msg.text, 550)}`);
    }
  }
  if (friction.length > 0) {
    const kept = friction.length <= 6 ? friction : [...friction.slice(0, 2), ...friction.slice(-4)];
    sections.push(`FRICTION & ERRORS:\n${kept.join("\n")}`);
  }
  if (editedFiles.length > 0) {
    sections.push(`FILES EDITED: ${editedFiles.slice(0, 15).join(", ")}`);
  }
  if (assistantMsgs.length >= 2) {
    sections.push(`EARLIER FINDING: ${clip(assistantMsgs.at(-2)!, 450)}`);
  }
  if (assistantMsgs.length >= 1) {
    sections.push(`FINAL REPLY: ${clip(assistantMsgs.at(-1)!, 1_100)}`);
  }

  return {
    digest: clip(sections.join("\n\n"), limit),
    lastOrdinal: ordered.at(-1)!.ordinal,
    humanText: humanTexts.join("\n"),
    hasWork,
  };
}
