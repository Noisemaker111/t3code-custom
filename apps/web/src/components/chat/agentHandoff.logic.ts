import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { replaceThreadLinks, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

export type AgentHandoffKind =
  | "launch"
  | "send"
  | "read"
  | "delegate"
  | "subagent-tool"
  | "message"
  | "notification";

export type AgentHandoffStatus = "running" | "completed" | "failed" | "stopped" | "queued" | "idle";

export interface AgentHandoffData {
  readonly kind: AgentHandoffKind;
  readonly verb: string;
  readonly targetName: string | null;
  readonly targetRef: ScopedThreadRef | null;
  readonly promptLabel: string;
  readonly prompt: string | null;
  readonly replyLabel: string;
  readonly reply: string | null;
  readonly status: AgentHandoffStatus;
  readonly statusNote: string | null;
  readonly mayHaveMorePrompt: boolean;
  readonly mayHaveMoreReply: boolean;
}

const T3_HANDOFF_TOOL_IDS = new Set([
  "t3_thread_launch",
  "t3_thread_start",
  "create_threads",
  "t3_thread_send",
  "t3_thread_read",
  "delegate_task",
  "delegate_batch",
  "task_status",
]);

const NATIVE_HANDOFF_TOOL_NAMES = new Set([
  "invoke_subagent",
  "send_message",
  "spawn_agent",
  "send_input",
  "agent",
  "task",
  "sendmessage",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function unwrapArgs(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || isSummarizedValue(input)) return undefined;
  return isRecord(input.args) ? input.args : input;
}

function normalizeRawToolSuffix(toolName: string | null | undefined): string {
  if (!toolName) return "";
  const trimmed = toolName.trim().toLowerCase();
  const tail = trimmed.split(/(?:__|[.:/])/u).at(-1) ?? trimmed;
  return tail
    .replace(/^run\s+/u, "")
    .replace(/\?$/u, "")
    .trim();
}

export function isAgentHandoffToolName(
  toolName: string | null | undefined,
  input?: unknown,
): boolean {
  const t3Id = resolveT3McpToolId(toolName);
  if (t3Id !== null) return T3_HANDOFF_TOOL_IDS.has(t3Id);
  const suffix = normalizeRawToolSuffix(toolName);
  if (NATIVE_HANDOFF_TOOL_NAMES.has(suffix)) return true;
  if (suffix === "swarm") {
    const args = unwrapArgs(input);
    return args?.action === "add";
  }
  return false;
}

export function isAgentHandoffNotification(item: OrchestrationV2TurnItem | undefined): boolean {
  if (item?.type !== "notification") return false;
  if (item.source.kind === "delegated_task" || item.source.kind === "subagent") return true;
  if (item.source.kind !== "system") return false;
  const detail = item.detail?.trim() ?? "";
  if (/^Target:\s+/m.test(detail) || /\b(?:thread:\/\/|t3_thread_read)\b/.test(detail)) {
    return true;
  }
  return /\b(?:launched thread|thread)\b/i.test(item.summary);
}

export function itemIsAgentHandoff(item: OrchestrationV2TurnItem | undefined): boolean {
  if (!item) return false;
  if (item.type === "subagent") return true;
  if (item.type === "notification") return isAgentHandoffNotification(item);
  if (item.type === "dynamic_tool") {
    return isAgentHandoffToolName(item.toolName, item.input);
  }
  return false;
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstNonEmptyString(...values: ReadonlyArray<unknown>): string | null {
  for (const value of values) {
    const text = trimmedString(value);
    if (text !== null) return text;
  }
  return null;
}

function parseMarkdownThreadLink(
  text: string | null | undefined,
  sourceEnvironmentId: EnvironmentId,
): { readonly title: string | null; readonly ref: ScopedThreadRef | null } {
  if (!text) return { title: null, ref: null };
  let title: string | null = null;
  let ref: ScopedThreadRef | null = null;
  replaceThreadLinks(text, (link) => {
    if (ref === null) {
      const candidate = threadLinkCandidates(link, sourceEnvironmentId)[0] ?? null;
      if (candidate !== null) ref = candidate;
    }
    return undefined;
  });
  const mdLink = /\[([^\]]+)\]\(([^)]+)\)/.exec(text);
  if (mdLink?.[1]?.trim()) {
    title = mdLink[1].trim();
  }
  if (ref === null && mdLink?.[2]) {
    const dest = mdLink[2].trim();
    const threadScheme = /^thread:\/\/(.+)$/.exec(dest);
    if (threadScheme?.[1]?.trim()) {
      ref = {
        environmentId: sourceEnvironmentId,
        threadId: ThreadId.make(decodeURIComponent(threadScheme[1].trim())),
      };
    }
  }
  return { title, ref };
}

export function parseNotificationHandoffDetail(
  detail: string | null | undefined,
  sourceEnvironmentId: EnvironmentId,
): {
  readonly targetTitle: string | null;
  readonly targetRef: ScopedThreadRef | null;
  readonly prompt: string | null;
  readonly reply: string | null;
  readonly fallbackText: string | null;
} {
  const raw = detail?.trim() ?? "";
  if (!raw) {
    return {
      targetTitle: null,
      targetRef: null,
      prompt: null,
      reply: null,
      fallbackText: null,
    };
  }
  const hasStructuredSections =
    /^Target:\s+/m.test(raw) || /^Sent:\s*$/m.test(raw) || /^Reply:\s*$/m.test(raw);
  if (!hasStructuredSections) {
    const parsedLink = parseMarkdownThreadLink(raw, sourceEnvironmentId);
    return {
      targetTitle: parsedLink.title,
      targetRef: parsedLink.ref,
      prompt: null,
      reply: null,
      fallbackText: raw,
    };
  }

  let targetLine: string | null = null;
  const lines = raw.split(/\r?\n/);
  let section: "none" | "sent" | "reply" = "none";
  const sentLines: string[] = [];
  const replyLines: string[] = [];

  for (const line of lines) {
    if (section === "none" && /^Target:\s*/.test(line)) {
      targetLine = line.replace(/^Target:\s*/, "").trim();
      continue;
    }
    if (/^Sent:\s*$/.test(line)) {
      section = "sent";
      continue;
    }
    if (/^Reply:\s*$/.test(line)) {
      section = "reply";
      continue;
    }
    if (section === "sent") sentLines.push(line);
    else if (section === "reply") replyLines.push(line);
  }

  const parsedLink = parseMarkdownThreadLink(targetLine, sourceEnvironmentId);
  const targetTitle =
    parsedLink.title ??
    (targetLine && !targetLine.includes("](") && !targetLine.startsWith("thread:")
      ? targetLine
      : null);

  return {
    targetTitle,
    targetRef: parsedLink.ref,
    prompt: sentLines.join("\n").trim() || null,
    reply: replyLines.join("\n").trim() || null,
    fallbackText: null,
  };
}

function parseJsonObject(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || value == null) return undefined;
  if (typeof value === "string") {
    try {
      return parseJsonObject(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      if (isRecord(block)) {
        const inner = block.text ?? (isRecord(block.content) ? block.content.text : undefined);
        const parsed = parseJsonObject(inner, depth + 1);
        if (parsed !== undefined) return parsed;
      }
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.structuredContent !== undefined) {
    const nested = parseJsonObject(value.structuredContent, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (value.content !== undefined) {
    const nested = parseJsonObject(value.content, depth + 1);
    if (nested !== undefined) return nested;
  }
  return value;
}

function plainTextFromOutput(value: unknown, depth = 0): string | null {
  if (depth > 4 || value == null) return null;
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => plainTextFromOutput(entry, depth + 1))
      .filter((entry): entry is string => entry !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") return value.text.trim() || null;
  if (value.type === "content" && isRecord(value.content)) {
    return plainTextFromOutput(value.content, depth + 1);
  }
  if (typeof value.summary === "string" && value.summary.trim()) return value.summary.trim();
  if (typeof value.result === "string" && value.result.trim()) return value.result.trim();
  if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
  if (typeof value.output === "string" && value.output.trim()) return value.output.trim();
  if (value.content !== undefined) return plainTextFromOutput(value.content, depth + 1);
  return null;
}

function extractMessagesFromThreadReadOutput(rawOutput: unknown): {
  readonly prompt: string | null;
  readonly reply: string | null;
} {
  const parsed = parseJsonObject(rawOutput);
  if (!parsed) return { prompt: null, reply: null };
  let reply: string | null = null;
  let prompt: string | null = null;
  if (Array.isArray(parsed.items)) {
    for (let index = parsed.items.length - 1; index >= 0; index -= 1) {
      const entry = parsed.items[index];
      if (!isRecord(entry)) continue;
      const type = typeof entry.type === "string" ? entry.type : "";
      const role = typeof entry.role === "string" ? entry.role : "";
      const text = trimmedString(entry.text);
      if (text === null) continue;
      if (reply === null && (type === "assistant_message" || role === "assistant")) {
        reply = text;
      } else if (prompt === null && (type === "user_message" || role === "user")) {
        prompt = text;
      }
      if (reply !== null && prompt !== null) break;
    }
  }
  if (reply === null) {
    reply = trimmedString(parsed.latestActivity);
  }
  return { prompt, reply };
}

function toolItemStatus(
  item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  isError: boolean,
): AgentHandoffStatus {
  if (isError || item.status === "failed") return "failed";
  if (item.status === "cancelled" || item.status === "interrupted") return "stopped";
  if (item.status === "pending") return "queued";
  if (item.status === "running" || item.status === "waiting") return "running";
  if (item.status === "idle") return "idle";
  return "completed";
}

function makeScopedRef(
  threadIdValue: unknown,
  environmentIdValue: unknown,
  sourceEnvironmentId: EnvironmentId,
): ScopedThreadRef | null {
  const tid = trimmedString(threadIdValue);
  if (tid === null) return null;
  const eid = trimmedString(environmentIdValue);
  return {
    environmentId: eid ? EnvironmentId.make(eid) : sourceEnvironmentId,
    threadId: ThreadId.make(tid),
  };
}

function deliveryNote(delivery: unknown): string | null {
  if (delivery === "steered") return "steered";
  if (delivery === "queued") return "queued";
  if (delivery === "restarted") return "restarted";
  return null;
}

export function extractAgentHandoffData(
  item: OrchestrationV2TurnItem,
  sourceEnvironmentId: EnvironmentId,
): AgentHandoffData | null {
  if (item.type === "notification") {
    if (!isAgentHandoffNotification(item)) return null;
    const parsed = parseNotificationHandoffDetail(item.detail, sourceEnvironmentId);
    const status: AgentHandoffStatus =
      item.outcome === "failed" ? "failed" : item.outcome === "cancelled" ? "stopped" : "completed";
    const summaryCleaned = item.summary
      .replace(/\s+(?:completed|finished|failed|stopped)$/i, "")
      .trim();
    const verb =
      status === "failed"
        ? "Failed"
        : status === "stopped"
          ? "Stopped"
          : parsed.targetTitle !== null
            ? "Finished"
            : "Alert";
    const targetName =
      parsed.targetTitle ??
      (summaryCleaned && !/^launched thread$/i.test(summaryCleaned) ? summaryCleaned : null);
    return {
      kind: "notification",
      verb,
      targetName,
      targetRef: parsed.targetRef,
      promptLabel: "Sent",
      prompt: parsed.prompt,
      replyLabel: status === "failed" ? "Error" : "Reply",
      reply: parsed.reply ?? parsed.fallbackText,
      status,
      statusNote: null,
      mayHaveMorePrompt: false,
      mayHaveMoreReply: item.detailTruncated === true,
    };
  }

  if (item.type !== "dynamic_tool") return null;
  if (!isAgentHandoffToolName(item.toolName, item.input)) return null;

  const args = unwrapArgs(item.input);
  const compact = compactDynamicToolOutput(item.output, item.toolName);
  const fullOutput = item.outputOmitted === true ? undefined : parseJsonObject(item.output);
  const isError = compact?.isError === true || item.status === "failed";
  const status = toolItemStatus(item, isError);
  const t3Id = resolveT3McpToolId(item.toolName);
  const suffix = normalizeRawToolSuffix(item.toolName);
  const mayHaveMorePrompt = isSummarizedValue(item.input);

  if (t3Id === "t3_thread_launch" || t3Id === "t3_thread_start" || t3Id === "create_threads") {
    const linkInfo = parseMarkdownThreadLink(
      firstNonEmptyString(compact?.link, fullOutput?.link),
      sourceEnvironmentId,
    );
    const targetRef =
      linkInfo.ref ??
      makeScopedRef(
        compact?.threadId ?? fullOutput?.threadId,
        compact?.environmentId ?? fullOutput?.environmentId ?? args?.environmentId,
        sourceEnvironmentId,
      );
    const batchTitles =
      Array.isArray(args?.threads) && args.threads.length > 0
        ? args.threads
            .map((entry) => (isRecord(entry) ? trimmedString(entry.title) : null))
            .filter((value): value is string => value !== null)
        : [];
    const targetName =
      firstNonEmptyString(
        args?.title,
        linkInfo.title,
        batchTitles.length > 0 ? batchTitles.join(", ") : null,
      ) ?? null;
    const prompt = firstNonEmptyString(
      args?.message,
      args?.prompt,
      Array.isArray(args?.threads)
        ? args.threads
            .map((entry) => {
              if (!isRecord(entry)) return null;
              const t = trimmedString(entry.title);
              const m = trimmedString(entry.message ?? entry.prompt);
              return m ? (t ? `${t}: ${m}` : m) : null;
            })
            .filter((value): value is string => value !== null)
            .join("\n\n")
        : null,
    );
    const errorReply = isError
      ? firstNonEmptyString(fullOutput?.message, plainTextFromOutput(item.output))
      : null;
    return {
      kind: "launch",
      verb: status === "running" ? "Launching" : "Launched",
      targetName,
      targetRef,
      promptLabel: "Prompt",
      prompt,
      replyLabel: "Error",
      reply: errorReply,
      status,
      statusNote: null,
      mayHaveMorePrompt,
      mayHaveMoreReply:
        isError && item.outputOmitted === true && (errorReply === null || errorReply.endsWith("…")),
    };
  }

  if (t3Id === "t3_thread_send") {
    const linkInfo = parseMarkdownThreadLink(
      firstNonEmptyString(compact?.link, fullOutput?.link),
      sourceEnvironmentId,
    );
    const targetRef =
      linkInfo.ref ??
      makeScopedRef(
        compact?.threadId ?? fullOutput?.threadId ?? args?.threadId,
        compact?.environmentId ?? fullOutput?.environmentId ?? args?.environmentId,
        sourceEnvironmentId,
      );
    const errorReply = isError
      ? firstNonEmptyString(fullOutput?.message, plainTextFromOutput(item.output))
      : null;
    return {
      kind: "send",
      verb: status === "running" ? "Sending to" : "Sent to",
      targetName: linkInfo.title,
      targetRef,
      promptLabel: "Sent",
      prompt: firstNonEmptyString(args?.message, args?.text),
      replyLabel: "Error",
      reply: errorReply,
      status,
      statusNote: deliveryNote(compact?.delivery ?? fullOutput?.delivery ?? args?.mode),
      mayHaveMorePrompt,
      mayHaveMoreReply:
        isError && item.outputOmitted === true && (errorReply === null || errorReply.endsWith("…")),
    };
  }

  if (t3Id === "t3_thread_read") {
    const returnedThread =
      compact?.thread ?? (isRecord(fullOutput?.thread) ? fullOutput.thread : undefined);
    const linkInfo = parseMarkdownThreadLink(
      firstNonEmptyString(returnedThread?.link),
      sourceEnvironmentId,
    );
    const targetRef =
      linkInfo.ref ??
      makeScopedRef(
        args?.threadId ?? returnedThread?.threadId,
        args?.environmentId,
        sourceEnvironmentId,
      );
    const extracted =
      item.outputOmitted === true
        ? {
            prompt: compact?.promptPreview ?? null,
            reply: compact?.replyPreview ?? null,
          }
        : extractMessagesFromThreadReadOutput(item.output);
    const reply =
      extracted.reply ??
      (isError ? firstNonEmptyString(fullOutput?.message, plainTextFromOutput(item.output)) : null);
    return {
      kind: "read",
      verb: status === "running" ? "Reading" : "Read",
      targetName: firstNonEmptyString(returnedThread?.title, linkInfo.title),
      targetRef,
      promptLabel: "Prompt",
      prompt: extracted.prompt,
      replyLabel: isError ? "Error" : "Reply",
      reply,
      status,
      statusNote: null,
      mayHaveMorePrompt: Boolean(extracted.prompt?.endsWith("…")),
      mayHaveMoreReply: item.outputOmitted === true && (reply === null || reply.endsWith("…")),
    };
  }

  if (t3Id === "delegate_task" || t3Id === "delegate_batch" || t3Id === "task_status") {
    const targetRef = makeScopedRef(
      compact?.childThreadId ?? fullOutput?.childThreadId,
      compact?.environmentId ?? (isRecord(args?.target) ? args.target.environmentId : undefined),
      sourceEnvironmentId,
    );
    const targetName = firstNonEmptyString(
      args?.title,
      args?.role,
      fullOutput?.title,
      t3Id === "delegate_batch" && Array.isArray(args?.tasks) ? `${args.tasks.length} tasks` : null,
    );
    const prompt = firstNonEmptyString(
      args?.task,
      args?.prompt,
      Array.isArray(args?.tasks)
        ? args.tasks
            .map((entry) => {
              if (!isRecord(entry)) return null;
              const t = trimmedString(entry.title ?? entry.role);
              const body = trimmedString(entry.task ?? entry.prompt);
              return body ? (t ? `${t}: ${body}` : body) : null;
            })
            .filter((value): value is string => value !== null)
            .join("\n\n")
        : null,
    );
    const reply =
      firstNonEmptyString(
        fullOutput?.summary,
        compact?.replyPreview,
        isError ? plainTextFromOutput(item.output) : null,
      ) ?? null;
    return {
      kind: "delegate",
      verb:
        t3Id === "task_status" ? "Checked task" : status === "running" ? "Delegating" : "Delegated",
      targetName,
      targetRef,
      promptLabel: "Prompt",
      prompt,
      replyLabel: isError ? "Error" : "Reply",
      reply,
      status,
      statusNote: null,
      mayHaveMorePrompt,
      mayHaveMoreReply: item.outputOmitted === true && (reply === null || reply.endsWith("…")),
    };
  }

  if (suffix === "send_message" || suffix === "sendmessage" || suffix === "send_input") {
    const targetName = firstNonEmptyString(
      args?.Recipient,
      args?.recipient,
      args?.to,
      args?.target,
      args?.agent_id,
    );
    const prompt = firstNonEmptyString(args?.Message, args?.message, args?.input, args?.text);
    const reply =
      firstNonEmptyString(
        compact?.replyPreview,
        item.outputOmitted === true ? null : plainTextFromOutput(item.output),
      ) ?? null;
    return {
      kind: "message",
      verb: status === "running" ? "Messaging" : "Messaged",
      targetName,
      targetRef: null,
      promptLabel: "Sent",
      prompt,
      replyLabel: isError ? "Error" : "Reply",
      reply,
      status,
      statusNote: null,
      mayHaveMorePrompt,
      mayHaveMoreReply: item.outputOmitted === true && (reply === null || reply.endsWith("…")),
    };
  }

  // Provider-native subagent invocation (`invoke_subagent`, `spawn_agent`, `Agent`, `Task`, `swarm add`)
  const targetName = firstNonEmptyString(
    args?.Role,
    args?.role,
    args?.name,
    args?.description,
    args?.TypeName,
    args?.subagent_type,
    item.title?.replace(/^(?:Run\s+|Running\s+|Sub-?agent:\s*)/i, "").replace(/\?$/u, ""),
  );
  const prompt = firstNonEmptyString(
    args?.Prompt,
    args?.prompt,
    args?.brief,
    args?.task,
    args?.explanation,
  );
  const reply =
    firstNonEmptyString(
      compact?.replyPreview,
      item.outputOmitted === true ? null : plainTextFromOutput(item.output),
    ) ?? null;
  return {
    kind: "subagent-tool",
    verb: status === "running" ? "Running subagent" : "Subagent",
    targetName,
    targetRef: null,
    promptLabel: "Prompt",
    prompt,
    replyLabel: isError ? "Error" : "Reply",
    reply,
    status,
    statusNote: null,
    mayHaveMorePrompt,
    mayHaveMoreReply: item.outputOmitted === true,
  };
}

const PREVIEW_CHAR_LIMIT = 260;
const PREVIEW_MAX_LINES = 4;

export function textExceedsInlinePreview(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length > PREVIEW_CHAR_LIMIT) return true;
  let lineBreaks = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed.charCodeAt(index) === 10) {
      lineBreaks += 1;
      if (lineBreaks >= PREVIEW_MAX_LINES) return true;
    }
  }
  return false;
}
