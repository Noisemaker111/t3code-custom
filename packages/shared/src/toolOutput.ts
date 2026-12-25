import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import {
  HTML_RENDER_TOOL_NAME,
  readHtmlRenderReference,
  type HtmlRenderReference,
} from "./htmlRender.ts";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "./mcpApp.ts";
import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

export const SEND_TO_USER_TOOL_NAME = "send_to_user";
// 4,000 UTF-16 units stay inside MAX_PARSED_BYTES even as 3-byte characters.
export const SEND_TO_USER_MAX_LENGTH = 4_000;

const MAX_PARSED_BYTES = 16_384;
const MAX_METADATA_BYTES = 8_192;
const MAX_ID_LENGTH = 256;
const MAX_THREADS = 100;
const MAX_PULL_REQUEST_ITEMS = 100;
const MAX_CONTENT_BLOCKS = 32;
const MAX_ENVELOPE_DEPTH = 4;
const MAX_ENVELOPE_NODES = 128;
const encoder = new TextEncoder();
// Antigravity's terminal tool prefixes an `acp-mcp-call` result's stdout with timestamps and exit status.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";

interface ResultReadBudget {
  remainingBytes: number;
  remainingNodes: number;
  exceeded: boolean;
}

interface ResultEnvelope {
  data?: Record<PropertyKey, unknown>;
  failed: boolean;
}

interface CompactToolOutput {
  isError?: true;
  threadId?: string;
  messageId?: string;
  taskId?: string;
  childThreadId?: string;
  scheduledTaskId?: string;
  environmentId?: string;
  link?: string;
  delivery?: "started" | "queued" | "steered" | "restarted";
  runStatus?: string;
  status?: "rolled_back";
  htmlRender?: HtmlRenderReference;
  [MCP_APP_OUTPUT_KEY]?: McpAppReference;
  thread?: { threadId: string; title?: string; link?: string; status?: string };
  threads?: Array<{ threadId?: string; status?: "rolled_back" }>;
  linkedCount?: number;
  unlinkedCount?: number;
  created?: boolean;
  state?: "open" | "closed" | "merged";
  guides?: Array<{ outcome: "started" | "running" | "failed" }>;
  checks?: Array<{ rerun: boolean }>;
  sentMessage?: string;
  promptPreview?: string;
  replyPreview?: string;
}

const MAX_HANDOFF_PROMPT_PREVIEW_CHARS = 600;
const MAX_HANDOFF_REPLY_PREVIEW_CHARS = 1_200;

const NATIVE_HANDOFF_TOOL_NAMES = new Set([
  "invoke_subagent",
  "send_message",
  "spawn_agent",
  "send_input",
  "agent",
  "task",
  "sendmessage",
]);

function normalizeRawToolSuffix(toolName: string | null | undefined): string {
  if (!toolName) return "";
  const trimmed = toolName.trim().toLowerCase();
  const tail = trimmed.split(/(?:__|[.:/])/u).at(-1) ?? trimmed;
  return tail
    .replace(/^run\s+/u, "")
    .replace(/\?$/u, "")
    .trim();
}

function isNativeHandoffToolName(toolName: string | null | undefined): boolean {
  return NATIVE_HANDOFF_TOOL_NAMES.has(normalizeRawToolSuffix(toolName));
}

function boundedPreviewText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function plainTextFromToolOutput(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || value == null) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => plainTextFromToolOutput(entry, depth + 1))
      .filter((entry): entry is string => entry !== undefined);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!Predicate.isObject(value)) return undefined;
  if (value.type === "text" && typeof value.text === "string")
    return value.text.trim() || undefined;
  if (value.type === "content" && Predicate.isObject(value.content)) {
    return plainTextFromToolOutput(value.content, depth + 1);
  }
  if (typeof value.summary === "string" && value.summary.trim()) return value.summary.trim();
  if (typeof value.result === "string" && value.result.trim()) return value.result.trim();
  if (typeof value.output === "string" && value.output.trim()) return value.output.trim();
  if (value.content !== undefined) return plainTextFromToolOutput(value.content, depth + 1);
  return undefined;
}

function extractThreadReadPreviews(data: Record<PropertyKey, unknown>): {
  readonly promptPreview?: string;
  readonly replyPreview?: string;
} {
  let replyPreview: string | undefined;
  let promptPreview: string | undefined;
  if (Array.isArray(data.items)) {
    for (let index = data.items.length - 1; index >= 0; index -= 1) {
      const entry = data.items[index];
      if (!Predicate.isObject(entry)) continue;
      const type = typeof entry.type === "string" ? entry.type : "";
      const role = typeof entry.role === "string" ? entry.role : "";
      const text = typeof entry.text === "string" ? entry.text : undefined;
      if (replyPreview === undefined && (type === "assistant_message" || role === "assistant")) {
        replyPreview = boundedPreviewText(text, MAX_HANDOFF_REPLY_PREVIEW_CHARS);
      } else if (promptPreview === undefined && (type === "user_message" || role === "user")) {
        promptPreview = boundedPreviewText(text, MAX_HANDOFF_PROMPT_PREVIEW_CHARS);
      }
      if (replyPreview !== undefined && promptPreview !== undefined) break;
    }
  }
  if (replyPreview === undefined) {
    replyPreview = boundedPreviewText(data.latestActivity, MAX_HANDOFF_REPLY_PREVIEW_CHARS);
  }
  return {
    ...(promptPreview === undefined ? {} : { promptPreview }),
    ...(replyPreview === undefined ? {} : { replyPreview }),
  };
}

function readResult(value: unknown, budget: ResultReadBudget, depth = 0): ResultEnvelope {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) {
    budget.exceeded = true;
    return { failed: false };
  }
  if (typeof value === "string") {
    if (value.length > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    const bytes = encoder.encode(value).byteLength;
    if (bytes > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    budget.remainingBytes -= bytes;
    try {
      return readResult(JSON.parse(value), budget, depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTENT_BLOCKS) {
      budget.exceeded = true;
      return { failed: false };
    }
    let data: ResultEnvelope["data"];
    let failed = false;
    for (const block of value) {
      const text = Predicate.isObject(block) ? block.text : undefined;
      const result = readResult(
        Predicate.isObject(text) ? (text.text ?? text) : text,
        budget,
        depth + 1,
      );
      data ??= result.data;
      failed ||= result.failed;
      if (budget.exceeded) break;
    }
    return { ...(data === undefined ? {} : { data }), failed };
  }
  if (!Predicate.isObject(value)) return { failed: false };
  const failed =
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    value.error != null;
  const terminal = typeof value.output === "string" ? value.output : "";
  const marker = terminal.indexOf(TERMINAL_OUTPUT_MARKER);
  const content =
    value.structuredContent ??
    value.content ??
    (marker === -1 ? undefined : terminal.slice(marker + TERMINAL_OUTPUT_MARKER.length));
  if (content !== undefined) {
    const nested = readResult(content, budget, depth + 1);
    return { ...nested, failed: failed || nested.failed };
  }
  return { data: value, failed };
}

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || value.trim() === "") {
    return undefined;
  }
  return Array.from(value).join("");
}

// All or nothing: a partial list would make the summary report wrong counts.
function readEntries<T>(
  value: unknown,
  read: (entry: { readonly [key: string]: unknown }) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PULL_REQUEST_ITEMS) return undefined;
  const entries: T[] = [];
  for (const entry of value) {
    const compact = Predicate.isObject(entry) ? read(entry) : undefined;
    if (compact === undefined) return undefined;
    entries.push(compact);
  }
  return entries;
}

export function compactDynamicToolOutput(
  value: unknown,
  toolName?: string | null,
): CompactToolOutput | undefined {
  const resolvedToolId = resolveT3McpToolId(toolName);
  const readsThread = resolvedToolId === "t3_thread_read";
  const isT3Handoff =
    resolvedToolId === "t3_thread_launch" ||
    resolvedToolId === "t3_thread_start" ||
    resolvedToolId === "t3_thread_send" ||
    resolvedToolId === "delegate_task" ||
    resolvedToolId === "delegate_batch" ||
    resolvedToolId === "task_status";
  const isNativeHandoff = resolvedToolId === null && isNativeHandoffToolName(toolName);
  const budget: ResultReadBudget = {
    // Thread-read pages can exceed the generic envelope budget before JSON escaping.
    remainingBytes: readsThread ? 128 * 1024 : MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(value, budget);
  const output: CompactToolOutput = result.failed ? { isError: true } : {};
  const data = budget.exceeded ? undefined : result.data;
  if (data !== undefined) {
    for (const key of ["threadId", "messageId", "taskId", "scheduledTaskId"] as const) {
      const id = boundedId(data[key]);
      if (id !== undefined) output[key] = id;
    }
    if (isT3Handoff) {
      const childThreadId = boundedId(data.childThreadId);
      if (childThreadId !== undefined) output.childThreadId = childThreadId;
      const environmentId = boundedId(data.environmentId);
      if (environmentId !== undefined) output.environmentId = environmentId;
      if (typeof data.link === "string" && data.link.length > 0 && data.link.length <= 2048) {
        output.link = data.link;
      }
      if (
        data.delivery === "started" ||
        data.delivery === "queued" ||
        data.delivery === "steered" ||
        data.delivery === "restarted"
      ) {
        output.delivery = data.delivery;
      }
      if (
        typeof data.status === "string" &&
        data.status !== "rolled_back" &&
        data.status.length <= 64
      ) {
        output.runStatus = data.status;
      }
      const summaryPreview = boundedPreviewText(data.summary, MAX_HANDOFF_REPLY_PREVIEW_CHARS);
      if (summaryPreview !== undefined) output.replyPreview = summaryPreview;
    }
    if (data.status === "rolled_back") output.status = "rolled_back";
    for (const key of ["linkedCount", "unlinkedCount"] as const) {
      const count = data[key];
      if (typeof count === "number" && Number.isSafeInteger(count)) output[key] = count;
    }
    if (typeof data.created === "boolean") output.created = data.created;
    if (data.state === "open" || data.state === "closed" || data.state === "merged") {
      output.state = data.state;
    }
    const guides = readEntries(data.guides, (entry) =>
      entry.outcome === "started" || entry.outcome === "running" || entry.outcome === "failed"
        ? ({ outcome: entry.outcome } as const)
        : undefined,
    );
    if (guides !== undefined) output.guides = guides;
    const checks = readEntries(data.checks, (entry) =>
      typeof entry.rerun === "boolean" ? { rerun: entry.rerun } : undefined,
    );
    if (checks !== undefined) output.checks = checks;
    if (
      typeof data.sentMessage === "string" &&
      data.sentMessage.trim() !== "" &&
      data.sentMessage.length <= SEND_TO_USER_MAX_LENGTH
    ) {
      output.sentMessage = data.sentMessage;
    }
    const htmlRender = readHtmlRenderReference(data.htmlRender);
    if (htmlRender !== undefined) output.htmlRender = htmlRender;
    const mcpApp = readMcpAppReference(data[MCP_APP_OUTPUT_KEY]);
    if (mcpApp !== undefined) output[MCP_APP_OUTPUT_KEY] = mcpApp;
    const thread = Predicate.isObject(data.thread) ? data.thread : undefined;
    const nestedThreadId = boundedId(thread?.threadId);
    if (nestedThreadId !== undefined) {
      output.thread = { threadId: nestedThreadId };
      if (readsThread && !result.failed && thread !== undefined) {
        const title = typeof thread.title === "string" ? thread.title.trim() : "";
        if (title.length > 0 && title.length <= 1024) output.thread.title = title;
        if (typeof thread.link === "string" && thread.link.length <= 2048) {
          output.thread.link = thread.link;
        }
        if (typeof thread.status === "string" && thread.status.length <= 64) {
          output.thread.status = thread.status;
        }
      }
    }
    if (readsThread && !result.failed) {
      const previews = extractThreadReadPreviews(data);
      const promptPreview =
        previews.promptPreview ??
        boundedPreviewText(data.promptPreview, MAX_HANDOFF_PROMPT_PREVIEW_CHARS);
      const replyPreview =
        previews.replyPreview ??
        boundedPreviewText(data.replyPreview, MAX_HANDOFF_REPLY_PREVIEW_CHARS);
      if (promptPreview !== undefined) output.promptPreview = promptPreview;
      if (replyPreview !== undefined) output.replyPreview = replyPreview;
    }
    if (isNativeHandoff && output.replyPreview === undefined) {
      const existingReply = boundedPreviewText(data.replyPreview, MAX_HANDOFF_REPLY_PREVIEW_CHARS);
      if (existingReply !== undefined) output.replyPreview = existingReply;
    }

    if (Array.isArray(data.threads)) {
      let complete = data.threads.length <= MAX_THREADS;
      const threads: NonNullable<CompactToolOutput["threads"]> = [];
      if (complete) {
        for (const entry of data.threads) {
          if (!Predicate.isObject(entry)) {
            complete = false;
            break;
          }
          const threadId = boundedId(entry.threadId);
          const rolledBack = entry.status === "rolled_back";
          if (threadId === undefined && !rolledBack) {
            complete = false;
            break;
          }
          threads.push({
            ...(threadId === undefined ? {} : { threadId }),
            ...(rolledBack ? { status: "rolled_back" as const } : {}),
          });
        }
      }
      if (complete) output.threads = threads;
      else {
        // Partial batches or top-level ids make the summary parser report a false creation count.
        delete output.threadId;
        delete output.status;
      }
    }
  }
  if (isNativeHandoff && output.replyPreview === undefined) {
    const plainReply = boundedPreviewText(
      plainTextFromToolOutput(value),
      MAX_HANDOFF_REPLY_PREVIEW_CHARS,
    );
    if (plainReply !== undefined) output.replyPreview = plainReply;
  }
  const oversized = () => encoder.encode(JSON.stringify(output)).byteLength > MAX_METADATA_BYTES;
  if (oversized()) {
    delete output.promptPreview;
    delete output.replyPreview;
    delete output.link;
  }
  if (oversized()) {
    delete output.threads;
    delete output.threadId;
    delete output.status;
    delete output.guides;
    delete output.checks;
  }
  const app = output[MCP_APP_OUTPUT_KEY];
  if (app?.csp !== undefined && oversized()) {
    const { csp: _csp, ...rest } = app;
    output[MCP_APP_OUTPUT_KEY] = rest;
  }
  if (oversized()) delete output[MCP_APP_OUTPUT_KEY];
  if (readsThread && output.thread && oversized()) {
    output.thread = { threadId: output.thread.threadId };
  }
  return Object.keys(output).length === 0 ? undefined : output;
}

// OpenCode 2 Code Mode reports a script's nested T3 tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

export function htmlRenderFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): HtmlRenderReference | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== HTML_RENDER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.htmlRender;
}

/** The text `send_to_user` showed the user, which clients render as the agent's own words. */
export function sentMessageFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.sentMessage;
}

/** The thread-owned file `preview_recording_stop` stored for the agent. */
export function previewRecordingIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (resolveT3McpToolId(item.toolName) !== "preview_recording_stop") return undefined;
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(item.output, budget);
  return result.failed || budget.exceeded ? undefined : boundedId(result.data?.id);
}

/**
 * Compact structured result a T3 MCP tool carries on its turn item.
 * Preserves every metadata field clients, summaries, and attachment retention read.
 */
export function compactT3McpToolOutput(
  toolName: string | null | undefined,
  value: unknown,
): Record<string, unknown> | undefined {
  const resolved = resolveT3McpToolId(toolName);
  if (resolved === null) return undefined;
  const compact = compactDynamicToolOutput(value, resolved);
  if (resolved === "preview_recording_stop" && !compact?.isError) {
    const recordingId = previewRecordingIdFromToolItem({ toolName: resolved, output: value });
    if (recordingId !== undefined) {
      return { ...compact, id: recordingId };
    }
  }
  return compact === undefined ? undefined : { ...compact };
}

/** Accept app references only when server and tool match the item, so tools cannot impersonate another app source. */
export function mcpAppFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): McpAppReference | undefined {
  // Valid MCP app tool names always carry a server qualifier (`server.tool` or `mcp__server__tool`).
  const toolName = item.toolName;
  if (
    item.output == null ||
    !toolName ||
    (!toolName.includes(".") && !toolName.startsWith("mcp__"))
  ) {
    return undefined;
  }
  const app = compactDynamicToolOutput(item.output)?.[MCP_APP_OUTPUT_KEY];
  return app !== undefined &&
    (toolName === `${app.server}.${app.tool}` ||
      toolName === claudeMcpToolName(app.server, app.tool))
    ? app
    : undefined;
}

// A superset of every needle below, so most outputs are rejected by this single scan.
const FAILURE_HINT =
  /enoent|no such|no files found|not found|commandnotfound|not recognized|cannot (?:find path|be found)|exit/i;

/** Some providers report completion even when command output describes a failure. */
export function toolOutputIndicatesFailure(text: string): boolean {
  return (
    FAILURE_HINT.test(text) &&
    (/file not found|no files found|enoent|no such file|commandnotfoundexception|command not found|is not recognized as the name of a cmdlet|a parameter cannot be found that matches parameter name/i.test(
      text,
    ) ||
      (/cannot find path/i.test(text) && /because it does not exist/i.test(text)) ||
      (/is not recognized/i.test(text) && /the term '/i.test(text)) ||
      /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
      /^[ \t]*(?:(?:command|process)[ \t]+)?exit(?:ed)? with code[ \t]+[1-9]\d*\.?[ \t]*\r?$/im.test(
        text,
      ) ||
      /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text))
  );
}

/** Whether a command failed. A reported exit code outranks text in its output. */
export function commandIndicatesFailure(command: {
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly output?: string | undefined;
}): boolean {
  if (command.exitCode !== undefined) return command.exitCode !== 0;
  const output = command.output ?? "";
  // Exit markers print last, so check the tail as well as the head.
  return (
    command.outputIndicatesFailure === true ||
    toolOutputIndicatesFailure(output.slice(0, 32_768)) ||
    (output.length > 32_768 && toolOutputIndicatesFailure(output.slice(-32_768)))
  );
}

export interface ToolOutputImage {
  readonly mimeType: string;
  readonly data?: string;
}

/** Raster types only, so agent SVG/HTML cannot be served inline. */
export function readToolOutputImage(block: unknown): ToolOutputImage | null {
  if (!Predicate.isObject(block) || block.type !== "image") return null;
  const source = Predicate.isObject(block.source) ? block.source : undefined;
  if (source !== undefined && source.type !== "base64") return null;
  const mimeType = source === undefined ? block.mimeType : source.media_type;
  const data = source === undefined ? block.data : source.data;
  if (typeof mimeType !== "string" || !isProviderSendTurnSupportedImageMimeType(mimeType)) {
    return null;
  }
  const image = { mimeType: mimeType.toLowerCase() };
  return typeof data === "string" ? { ...image, data } : image;
}

function outputBlocks(value: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(value)) return value;
  if (Predicate.isObject(value) && Array.isArray(value.content)) return value.content;
  return [value];
}

export const MAX_TOOL_OUTPUT_IMAGES = 8;

export const MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH =
  Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;

export function toolOutputImageBlocks(value: unknown): ReadonlyArray<unknown> {
  const blocks: unknown[] = [];
  for (const block of outputBlocks(value)) {
    if (readToolOutputImage(block) === null) continue;
    blocks.push(block);
    if (blocks.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return blocks;
}

/** Order defines the shared tool-output-image asset index. */
export function toolOutputImages(value: unknown): ReadonlyArray<ToolOutputImage> {
  return toolOutputImageBlocks(value).flatMap((block) => readToolOutputImage(block) ?? []);
}

export function mcpToolResultOutput(result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): unknown {
  const structuredContent =
    (Array.isArray(result.structuredContent) || Predicate.isObject(result.structuredContent)) &&
    Object.keys(result.structuredContent).length === 0
      ? undefined
      : result.structuredContent;
  if (structuredContent != null && toolOutputImages(result.content).length > 0) {
    return { content: result.content, structuredContent };
  }
  return structuredContent ?? result.content;
}

export const TOOL_OUTPUT_MASK_MAX_BYTES = 16_384;
const TOOL_OUTPUT_MASK_HEAD_BYTES = 6_144;
const TOOL_OUTPUT_MASK_TAIL_BYTES = 6_144;

export interface MaskOversizedToolOutputOptions {
  readonly maxBytes?: number | undefined;
  readonly headBytes?: number | undefined;
  readonly tailBytes?: number | undefined;
  readonly offloadPath?: string | undefined;
}

function toolOutputMaskDisabled(): boolean {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.TOOL_OUTPUT_MASK_OFF === "1";
}

const utf8Decoder = new TextDecoder();

/**
 * Masks oversized tool-output text to a head/tail excerpt; the caller offloads the full text.
 * Pure and fail-open: text at or under the limit passes through untouched,
 * as does every text when `TOOL_OUTPUT_MASK_OFF=1`.
 */
export function maskOversizedToolOutput(
  text: string,
  options: MaskOversizedToolOutputOptions = {},
): string {
  if (toolOutputMaskDisabled()) return text;
  const bytes = encoder.encode(text);
  const maxBytes = options.maxBytes ?? TOOL_OUTPUT_MASK_MAX_BYTES;
  if (bytes.byteLength <= maxBytes) return text;
  const headBytes = Math.min(options.headBytes ?? TOOL_OUTPUT_MASK_HEAD_BYTES, bytes.byteLength);
  const tailBytes = Math.min(
    options.tailBytes ?? TOOL_OUTPUT_MASK_TAIL_BYTES,
    Math.max(0, bytes.byteLength - headBytes),
  );
  const head = utf8Decoder.decode(bytes.subarray(0, headBytes));
  const tail = utf8Decoder.decode(bytes.subarray(bytes.byteLength - tailBytes));
  const omittedKb = Math.max(1, Math.ceil((bytes.byteLength - headBytes - tailBytes) / 1024));
  const where =
    options.offloadPath === undefined ? "" : `; full output saved to ${options.offloadPath}`;
  return `${head}\n...[omitted ${omittedKb} KB${where}]...\n${tail}`;
}

export interface MaskOversizedToolOutputContentOptions {
  readonly maxBytes?: number | undefined;
  readonly headBytes?: number | undefined;
  readonly tailBytes?: number | undefined;
  /** Sync lookup of the offload path the caller already wrote for a text block. */
  readonly resolveOffloadPath?:
    | ((text: string, blockIndex: number) => string | undefined)
    | undefined;
}

/**
 * Structured counterpart of `maskOversizedToolOutput` for MCP content
 * blocks: masks oversized `text` blocks in a bare string, a block array,
 * a `{ content }` envelope, or a single text block. Everything else —
 * image blocks, small text, structured fields — passes through untouched.
 */
export function maskOversizedToolOutputContent<A>(
  value: A,
  options: MaskOversizedToolOutputContentOptions = {},
): A {
  if (toolOutputMaskDisabled()) return value;
  const maskText = (text: string, blockIndex: number): string =>
    maskOversizedToolOutput(text, {
      maxBytes: options.maxBytes,
      headBytes: options.headBytes,
      tailBytes: options.tailBytes,
      offloadPath: options.resolveOffloadPath?.(text, blockIndex),
    });
  const maskBlock = (block: unknown, blockIndex: number): unknown => {
    if (typeof block === "string") return maskText(block, blockIndex);
    if (!Predicate.isObject(block) || block.type !== "text") return block;
    if (typeof block.text === "string") {
      return { ...block, text: maskText(block.text, blockIndex) };
    }
    if (Predicate.isObject(block.text) && typeof block.text.text === "string") {
      return {
        ...block,
        text: { ...block.text, text: maskText(block.text.text, blockIndex) },
      };
    }
    return block;
  };
  if (typeof value === "string") return maskText(value, 0) as A;
  if (Array.isArray(value)) {
    return value.map((block, index) => maskBlock(block, index)) as A;
  }
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return {
      ...value,
      content: value.content.map((block, index) => maskBlock(block, index)),
    } as A;
  }
  return maskBlock(value, 0) as A;
}

export function omitToolOutputImageData(value: unknown): unknown {
  const omit = (block: unknown) => {
    const image = readToolOutputImage(block);
    return image?.data === undefined ? block : { type: "image", mimeType: image.mimeType };
  };
  if (Array.isArray(value)) return value.map(omit);
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return { ...value, content: value.content.map(omit) };
  }
  return omit(value);
}
