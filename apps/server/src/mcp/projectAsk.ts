import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";

const execFileAsync = promisify(execFile);

export const DEFAULT_LOCAL_EMBER_URL = "http://127.0.0.1:8319/v1/chat/completions";
export const DEFAULT_LOCAL_EMBER_MODEL = "muse-ember-1.1";

const DEFAULT_ASK_TIMEOUT_MS = 25_000;
const MAX_ASK_ATTEMPTS = 2;

export interface ProjectAskThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface ProjectAskThreadContext {
  readonly threadId: string;
  readonly title: string;
  readonly provider: string;
  readonly model: string;
  readonly idleMinutes: number | null;
  readonly messages: ReadonlyArray<ProjectAskThreadMessage>;
}

export interface ProjectAskInput {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
  readonly question: string;
  readonly threads: ReadonlyArray<ProjectAskThreadContext>;
  readonly emberUrl?: string | undefined;
  readonly model?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ProjectAskResult {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly answer: string;
  /** Whether the question needs work done in the project, which a worker does. */
  readonly needsWorker: boolean;
  /** A short task for that worker (`delegate_task` with `target.projectId`). */
  readonly suggestedWorkerTask: string | null;
  /** Old names of `needsWorker` and `suggestedWorkerTask`, kept for earlier callers. */
  readonly needsMainChat: boolean;
  readonly suggestedMainPrompt: string | null;
  readonly mode: "ember" | "unavailable";
  readonly threadsChecked: number;
}

function readCappedFile(filePath: string, maxChars: number): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const text = readFileSync(filePath, "utf8").trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n...[truncated]` : text;
  } catch {
    return null;
  }
}

async function readRecentCommits(
  workspaceRoot: string,
  limit = 12,
): Promise<ReadonlyArray<string>> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", workspaceRoot, "log", "-n", String(limit), "--date=short", "--format=%ad %h %s"],
      { timeout: 2500, windowsHide: true },
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function readRecentDocs(
  workspaceRoot: string,
  maxDocs = 2,
  maxChars = 2200,
): ReadonlyArray<{ readonly name: string; readonly excerpt: string }> {
  const docsDir = path.join(workspaceRoot, "docs");
  if (!existsSync(docsDir)) return [];
  try {
    const candidates = readdirSync(docsDir)
      .filter((file) => file.endsWith(".md"))
      .map((file) => {
        const full = path.join(docsDir, file);
        return { name: `docs/${file}`, full, mtime: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, maxDocs);
    const out: Array<{ name: string; excerpt: string }> = [];
    for (const candidate of candidates) {
      const excerpt = readCappedFile(candidate.full, maxChars);
      if (excerpt) out.push({ name: candidate.name, excerpt });
    }
    return out;
  } catch {
    return [];
  }
}

function formatProjectAskPacket(input: {
  readonly projectTitle: string;
  readonly agentsMd: string | null;
  readonly commits: ReadonlyArray<string>;
  readonly docs: ReadonlyArray<{ readonly name: string; readonly excerpt: string }>;
  readonly threads: ReadonlyArray<ProjectAskThreadContext>;
}): string {
  const sections: Array<string> = [`# Project: ${input.projectTitle}`];
  if (input.commits.length > 0) {
    sections.push(`## Recent commits\n${input.commits.join("\n")}`);
  }
  if (input.agentsMd) {
    sections.push(`## AGENTS.md\n${input.agentsMd}`);
  }
  for (const doc of input.docs) {
    sections.push(`## ${doc.name}\n${doc.excerpt}`);
  }
  if (input.threads.length > 0) {
    const rendered = input.threads.map((thread) => {
      const msgs = thread.messages
        .map(
          (m) =>
            `  [${m.role}] ${m.text.length > 900 ? `${m.text.slice(0, 900)}...[truncated]` : m.text}`,
        )
        .join("\n");
      const age = thread.idleMinutes === null ? "" : `, ${thread.idleMinutes}m idle`;
      return `### Thread "${thread.title}" (${thread.provider}/${thread.model}${age})\n${msgs}`;
    });
    sections.push(`## Latest T3 threads (read-only snapshot)\n${rendered.join("\n\n")}`);
  }
  return sections.join("\n\n");
}

// The briefer model may still end with the old "Main chat needed" line; both mean the same.
const WORKER_DIRECTIVE = /^\s*(?:Worker|Main chat) needed:\s*(yes|no)\b(?:\s*[—:-]\s*(.+))?$/i;

export function parseWorkerDirective(raw: string): {
  readonly answer: string;
  readonly needsWorker: boolean;
  readonly suggestedWorkerTask: string | null;
} {
  const lines = raw.trim().split(/\r?\n/);
  let needsWorker = false;
  let suggestedWorkerTask: string | null = null;
  const kept: Array<string> = [];
  for (const line of lines) {
    const match = WORKER_DIRECTIVE.exec(line);
    if (match) {
      needsWorker = match[1]?.toLowerCase() === "yes";
      const task = match[2]?.trim();
      suggestedWorkerTask = needsWorker && task ? task : null;
    } else {
      kept.push(line);
    }
  }
  return {
    answer: kept.join("\n").trim() || raw.trim(),
    needsWorker,
    suggestedWorkerTask,
  };
}

const withOldNames = (needsWorker: boolean, suggestedWorkerTask: string | null) => ({
  needsWorker,
  suggestedWorkerTask,
  needsMainChat: needsWorker,
  suggestedMainPrompt: suggestedWorkerTask,
});

export async function runProjectAsk(input: ProjectAskInput): Promise<ProjectAskResult> {
  const agentsMd = readCappedFile(path.join(input.workspaceRoot, "AGENTS.md"), 2800);
  const commits = await readRecentCommits(input.workspaceRoot, 12);
  const docs = readRecentDocs(input.workspaceRoot, 2, 2200);
  const packet = formatProjectAskPacket({
    projectTitle: input.projectTitle,
    agentsMd,
    commits,
    docs,
    threads: input.threads,
  });

  const url = input.emberUrl ?? process.env.T3_LOCAL_EMBER_URL ?? DEFAULT_LOCAL_EMBER_URL;
  const model = input.model ?? DEFAULT_LOCAL_EMBER_MODEL;
  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  const requestBody = JSON.stringify({
    model,
    temperature: 0.2,
    max_tokens: 2400,
    messages: [
      {
        role: "system",
        content:
          "You are a fast, read-only $0 project briefer inside T3 Code. Answer the question accurately from the provided repo + recent-thread snapshot in <=180 words of plain English. Never echo or dump raw snapshot headers or AGENTS.md. Never invent facts not in the snapshot; state gaps plainly. End with one final line: `Worker needed: no` when the answer is enough, or `Worker needed: yes: <1-2 line task for a worker sent into that project>` when the question needs work done there.",
      },
      {
        role: "user",
        content: `Question: ${input.question}\n\n${packet}`,
      },
    ],
  });

  let lastError = "Ember did not respond";
  for (let attempt = 1; attempt <= MAX_ASK_ATTEMPTS; attempt++) {
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        body: requestBody,
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if ((response.status === 429 || response.status >= 500) && attempt < MAX_ASK_ATTEMPTS) {
          await Effect.runPromise(Effect.sleep(`${600 * attempt} millis`));
          continue;
        }
        break;
      }
      const payload = (await response.json()) as {
        choices?: ReadonlyArray<{ message?: { content?: string | null } }>;
      };
      const content = String(payload.choices?.[0]?.message?.content ?? "").trim();
      if (!content) {
        lastError = "empty response";
        if (attempt < MAX_ASK_ATTEMPTS) continue;
        break;
      }
      if (content.startsWith("# Project:") && content.includes("\n## AGENTS.md\n")) {
        lastError = "model echoed raw project packet";
        if (attempt < MAX_ASK_ATTEMPTS) continue;
        break;
      }
      const parsed = parseWorkerDirective(content);
      return {
        projectId: input.projectId,
        projectTitle: input.projectTitle,
        answer: parsed.answer,
        ...withOldNames(parsed.needsWorker, parsed.suggestedWorkerTask),
        mode: "ember",
        threadsChecked: input.threads.length,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < MAX_ASK_ATTEMPTS) {
        await Effect.runPromise(Effect.sleep(`${400 * attempt} millis`));
        continue;
      }
    }
  }

  const latestCommit = commits[0] ? ` Latest commit: ${commits[0]}.` : "";
  return {
    projectId: input.projectId,
    projectTitle: input.projectTitle,
    answer: `Quick ask (${model}) could not summarize ${input.projectTitle} right now (${lastError}).${latestCommit} Retry in a moment or inspect the project directly.`,
    ...withOldNames(false, null),
    mode: "unavailable",
    threadsChecked: input.threads.length,
  };
}
