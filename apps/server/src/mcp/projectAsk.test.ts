import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildColdCompactHandoff } from "./coldCompactHandoff.ts";
import { parseMainChatDirective, runProjectAsk } from "./projectAsk.ts";

describe("projectAsk & coldCompactHandoff", () => {
  it("parses Main chat needed directives cleanly", () => {
    const noMain = parseMainChatDirective("Compute is a dynamic pool.\nMain chat needed: no");
    expect(noMain.answer).toBe("Compute is a dynamic pool.");
    expect(noMain.needsMainChat).toBe(false);
    expect(noMain.suggestedMainPrompt).toBeNull();

    const yesMain = parseMainChatDirective(
      "Storage guard needs a patch.\nMain chat needed: yes — Add reserve check to artifact copy",
    );
    expect(yesMain.needsMainChat).toBe(true);
    expect(yesMain.suggestedMainPrompt).toBe("Add reserve check to artifact copy");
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
                      "Compute owns dynamic whole-network supervision.\nMain chat needed: no",
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch,
      });

      expect(res.mode).toBe("ember");
      expect(res.answer).toContain("dynamic whole-network supervision");
      expect(res.needsMainChat).toBe(false);
      expect(res.threadsChecked).toBe(1);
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
      expect(handoff.packet).toContain("<CONTEXT_HANDOFF>");
      expect(handoff.packet).toContain("docs/system-protection.md");
      expect(handoff.packet).toContain("Most Recent Turns (verbatim)");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
