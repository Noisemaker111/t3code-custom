import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildColdCompactHandoff } from "./coldCompactHandoff.ts";
import { parseWorkerDirective, runProjectAsk } from "./projectAsk.ts";

describe("projectAsk & coldCompactHandoff", () => {
  // No project has a main chat any more: work that a question needs goes to a worker. The
  // briefer may still write the old line, which has to keep parsing.
  it.each([
    "Worker needed: yes — Add reserve check to artifact copy",
    "Main chat needed: yes — Add reserve check to artifact copy",
  ])("parses a worker directive: %s", (directive) => {
    const parsed = parseWorkerDirective(`Storage guard needs a patch.\n${directive}`);
    expect(parsed.answer).toBe("Storage guard needs a patch.");
    expect(parsed.needsWorker).toBe(true);
    expect(parsed.suggestedWorkerTask).toBe("Add reserve check to artifact copy");

    const none = parseWorkerDirective("Compute is a dynamic pool.\nWorker needed: no");
    expect(none.needsWorker).toBe(false);
    expect(none.suggestedWorkerTask).toBeNull();
  });

  it("grounds project ask on AGENTS.md, newest docs, and recent threads", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "t3-project-ask-"));
    try {
      writeFileSync(path.join(tmp, "AGENTS.md"), "# Compute\nDynamic resource pool.");
      mkdirSync(path.join(tmp, "docs"));
      writeFileSync(path.join(tmp, "docs", "protection.md"), "# Protection\nHardware first.");

      const res = await runProjectAsk({
        projectId: "proj-1",
        projectTitle: "Compute",
        workspaceRoot: tmp,
        question: "What does Compute own?",
        threads: [
          {
            threadId: "t-1",
            title: "System protection",
            provider: "codex",
            model: "gpt-6.3",
            idleMinutes: 20,
            messages: [{ role: "assistant", text: "Whole-network dynamic supervision." }],
          },
        ],
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      "Compute owns dynamic whole-network supervision.\nWorker needed: yes — Pin the pool size",
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch,
      });

      expect(res.mode).toBe("ember");
      expect(res.answer).toContain("dynamic whole-network supervision");
      expect(res.needsWorker).toBe(true);
      expect(res.suggestedWorkerTask).toBe("Pin the pool size");
      // Earlier callers read the old names.
      expect(res.needsMainChat).toBe(true);
      expect(res.suggestedMainPrompt).toBe("Pin the pool size");
      expect(res.threadsChecked).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retries transient 429 and never dumps raw project text when Ember is unavailable", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "t3-project-ask-fail-"));
    try {
      writeFileSync(path.join(tmp, "AGENTS.md"), "# Secret Project\nRaw agents instructions.");

      let calls = 0;
      const recovered = await runProjectAsk({
        projectId: "proj-2",
        projectTitle: "Secret",
        workspaceRoot: tmp,
        question: "What is this?",
        threads: [],
        timeoutMs: 1_000,
        fetchImpl: (async () => {
          calls += 1;
          if (calls === 1) return new Response("rate limited", { status: 429 });
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: "Short answer.\nWorker needed: no" } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as typeof fetch,
      });
      expect(calls).toBe(2);
      expect(recovered.mode).toBe("ember");
      expect(recovered.answer).toBe("Short answer.");

      const failed = await runProjectAsk({
        projectId: "proj-2",
        projectTitle: "Secret",
        workspaceRoot: tmp,
        question: "What is this?",
        threads: [],
        timeoutMs: 200,
        fetchImpl: (async () => {
          throw new Error("timeout");
        }) as typeof fetch,
      });
      expect(failed.mode).toBe("unavailable");
      expect(failed.answer).not.toContain("## AGENTS.md");
      expect(failed.answer).not.toContain("# Project:");
      expect(failed.answer).toContain("could not summarize");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes reversible archive and anchored summary for cold-cache handoff", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "t3-cold-handoff-"));
    try {
      const handoff = await buildColdCompactHandoff({
        threadId: "thread-cold-1",
        threadTitle: "Why compute pins the PC",
        usedTokens: 71_000,
        idleMinutes: 86,
        reason: "cold-cache",
        archiveDir: tmp,
        messages: [
          { role: "user", text: "Protect hardware first." },
          { role: "assistant", text: "Committed docs/system-protection.md." },
          { role: "user", text: "Check anti-cheat." },
          { role: "assistant", text: "Added aggregate-only counter rule." },
          { role: "user", text: "Keep going." },
        ],
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "Goal: system-wide protection. Verified: docs/system-protection.md.",
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch,
      });

      expect(handoff.mode).toBe("ember");
      expect(handoff.archivePath).toContain(tmp);
      expect(handoff.handoffUrl).toMatch(/^file:\/\/\//);
      expect(handoff.packet).toContain("<CONTEXT_HANDOFF>");
      expect(handoff.packet).toContain("docs/system-protection.md");
      expect(handoff.packet).toContain(handoff.handoffUrl!);
      expect(handoff.packet).not.toContain("## 1. Jon's Exact Words");
      expect(handoff.packet).not.toContain("Most Recent Turns (verbatim)");
      expect(handoff.packet.length).toBeLessThan(800);

      const fileContent = readFileSync(handoff.archivePath!, "utf8");
      expect(fileContent).toContain("docs/system-protection.md");
      expect(fileContent).toContain("Most Recent Turns (verbatim)");
      expect(fileContent).toContain("## 1. Jon's Exact Words & Standing Rulings");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
