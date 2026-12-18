import { mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DEFAULT_LOCAL_EMBER_MODEL, DEFAULT_LOCAL_EMBER_URL } from "./projectAsk.ts";

export interface HandoffTimelineMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface ColdCompactHandoffInput {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly usedTokens: number;
  readonly idleMinutes: number;
  readonly reason: "cold-cache" | "quota-handoff";
  readonly messages: ReadonlyArray<HandoffTimelineMessage>;
  readonly archiveDir?: string | undefined;
  readonly emberUrl?: string | undefined;
  readonly model?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ColdCompactHandoffResult {
  readonly packet: string;
  readonly archivePath: string | null;
  readonly mode: "ember" | "deterministic";
}

function defaultArchiveDir(): string {
  return path.join(os.homedir(), ".t3", "userdata", "compactions");
}

function writeRawArchive(input: ColdCompactHandoffInput): string | null {
  try {
    const dir = input.archiveDir ?? defaultArchiveDir();
    mkdirSync(dir, { recursive: true });
    const safeId = input.threadId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(dir, `${safeId}-handoff-${stamp}.md`);
    const body = [
      `# Raw Handoff Archive: ${input.threadTitle} (${input.threadId})`,
      `Reason: ${input.reason} | Prior context: ~${Math.round(input.usedTokens / 1000)}k tok | Idle: ${Math.round(input.idleMinutes)}m`,
      "",
      ...input.messages.map((m, idx) => `## #item-${idx + 1} [${m.role}]\n\n${m.text}\n`),
    ].join("\n");
    writeFileSync(filePath, body, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

function maskForSummary(messages: ReadonlyArray<HandoffTimelineMessage>): string {
  return messages
    .map((m, idx) => {
      const trimmed = m.text.trim();
      const body =
        trimmed.length > 1400
          ? `${trimmed.slice(0, 900)}\n...[masked ${trimmed.length - 1200} chars; full text in archive #item-${idx + 1}]...\n${trimmed.slice(-300)}`
          : trimmed;
      return `[#item-${idx + 1} ${m.role}]\n${body}`;
    })
    .join("\n\n");
}

function renderTailTurns(messages: ReadonlyArray<HandoffTimelineMessage>, count = 4): string {
  return messages
    .slice(-count)
    .map((m) => {
      const text = m.text.trim();
      const clipped = text.length > 1200 ? `${text.slice(0, 1200)}...[truncated]` : text;
      return `- [${m.role}]: ${clipped}`;
    })
    .join("\n");
}

export async function buildColdCompactHandoff(
  input: ColdCompactHandoffInput,
): Promise<ColdCompactHandoffResult> {
  const archivePath = input.messages.length > 0 ? writeRawArchive(input) : null;
  const tailTurns = renderTailTurns(input.messages, 4);
  const olderMessages = input.messages.slice(0, Math.max(0, input.messages.length - 4));

  let summary: string | null = null;
  if (olderMessages.length > 0) {
    const url = input.emberUrl ?? process.env.T3_LOCAL_EMBER_URL ?? DEFAULT_LOCAL_EMBER_URL;
    const model = input.model ?? DEFAULT_LOCAL_EMBER_MODEL;
    const fetchFn = input.fetchImpl ?? fetch;
    const masked = maskForSummary(olderMessages).slice(-14_000);
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 1800,
          messages: [
            {
              role: "system",
              content:
                "Compress the prior thread slice into a crisp, zero-hallucination anchored handoff (<=220 words) with 4 short sections: Goal, Verified State & Files, User Decisions/Constraints, and Open/Dead-Ends. Keep exact paths, commands, and verbatim user rules; invent nothing.",
            },
            {
              role: "user",
              content: `Thread: ${input.threadTitle}\n\n${masked}`,
            },
          ],
        }),
      });
      if (response.ok) {
        const payload = (await response.json()) as {
          choices?: ReadonlyArray<{ message?: { content?: string | null } }>;
        };
        const content = String(payload.choices?.[0]?.message?.content ?? "").trim();
        if (content) summary = content;
      }
    } catch {
      summary = null;
    }
  }

  const header =
    input.reason === "quota-handoff"
      ? `[CONTEXT_HANDOFF from "${input.threadTitle}" (${input.threadId}) — auto-compacted & routed to a healthy provider because the prior provider hit quota/429]`
      : `[CONTEXT_HANDOFF for "${input.threadTitle}" — auto-compacted on cold wake (${Math.round(input.usedTokens / 1000)}k tok, ${Math.round(input.idleMinutes)}m idle) to preserve state without a cold-cache rewrite]`;

  const sections = [header];
  if (archivePath) {
    sections.push(`Full raw transcript archive (reversible): ${archivePath}`);
  }
  if (summary) {
    sections.push(`## Anchored Summary\n${summary}`);
  }
  if (tailTurns) {
    sections.push(`## Most Recent Turns (verbatim)\n${tailTurns}`);
  }

  return {
    packet: `<CONTEXT_HANDOFF>\n${sections.join("\n\n")}\n</CONTEXT_HANDOFF>`,
    archivePath,
    mode: summary ? "ember" : "deterministic",
  };
}
