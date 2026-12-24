// Turns a thread's items into the text a review reads: every prompt, thought, command, tool call
// and reply, in order. Long bodies keep their start and end; no item is left out.
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

// About 2,000 tokens, which a CPU model reads in seconds.
export const CHUNK_CHARS = 8_000;

/** Errors end their output and requests open their text, so both ends stay. */
const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.floor(max / 3))} […] ${text.slice(-Math.ceil((max * 2) / 3))}`;

const json = (value: unknown) =>
  typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? "");

const isHuman = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" && item.createdBy === "user";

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
