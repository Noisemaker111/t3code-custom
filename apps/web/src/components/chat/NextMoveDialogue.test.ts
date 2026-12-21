import { describe, expect, it } from "vite-plus/test";

import { extractNextMoveFacts, normalizeNextMoveResponse } from "./NextMoveApi";

describe("NextMoveApi", () => {
  it("extracts last exit code, check status, fail streak, and unverified claim facts", () => {
    const passing = extractNextMoveFacts({
      runId: "r-2",
      runs: [
        { id: "r-1", status: "failed" },
        { id: "r-2", status: "completed" },
      ],
      messages: [{ role: "assistant", runId: "r-2", text: "Fixed and verified." }],
      turnItems: [
        {
          type: "command_execution",
          runId: "r-2",
          input: "bun test src/server/ettin.test.ts",
          status: "completed",
          exitCode: 0,
        },
      ],
      bgWorkRunning: false,
      openIncidents: 2,
    });
    expect(passing.lastAssistantText).toBe("Fixed and verified.");
    expect(passing.facts).toEqual({
      bgWorkRunning: false,
      lastExitCode: 0,
      checkPassed: true,
      failStreak: 0,
      openIncidents: 2,
      unverifiedClaim: false,
    });

    const unverified = extractNextMoveFacts({
      runId: "r-3",
      runs: [
        { id: "r-2", status: "completed" },
        { id: "r-3", status: "failed" },
      ],
      messages: [
        { role: "assistant", runId: "r-3", text: "That should work now, haven't run tests." },
      ],
      turnItems: [
        {
          type: "command_execution",
          runId: "r-3",
          input: "echo done",
          status: "completed",
          exitCode: 1,
        },
      ],
      bgWorkRunning: true,
    });
    expect(unverified.facts).toEqual({
      bgWorkRunning: true,
      lastExitCode: 1,
      checkPassed: null,
      failStreak: 1,
      openIncidents: 0,
      unverifiedClaim: true,
    });
  });

  it("preserves blind shuffled option order and abstains when show is false", () => {
    const shuffled = [
      { id: "opt-3", slot: 0, text: "Check the logs" },
      { id: "opt-1", slot: 1, text: "Run tests" },
      { id: "opt-4", slot: 2, text: "Ship it" },
      { id: "opt-2", slot: 3, text: "Pause here" },
    ];

    const res = normalizeNextMoveResponse({
      ok: true,
      show: true,
      impressionId: "imp-1",
      modelVersion: "bandit-v1",
      options: shuffled,
    });
    expect(res.ok).toBe(true);
    expect(res.show).toBe(true);
    expect(res.options).toEqual(shuffled);

    const abstain = normalizeNextMoveResponse({
      ok: true,
      show: false,
      impressionId: "imp-2",
      modelVersion: "bandit-v1",
      options: [],
    });
    expect(abstain).toEqual({
      ok: true,
      show: false,
      impressionId: "imp-2",
      modelVersion: "bandit-v1",
      options: [],
    });

    expect(normalizeNextMoveResponse({ ok: true, show: true, options: [] }).show).toBe(false);
  });

  it("keeps the last 500 characters (tail) of long assistant replies to match Ettin state_tail", () => {
    const head = "TOP_HEADER_".repeat(60);
    const tail = "END_SUMMARY_WANT_TESTS";
    const fullText = `${head}${tail}`;
    expect(fullText.length).toBeGreaterThan(500);

    const extracted = extractNextMoveFacts({
      runId: "r-tail",
      runs: [{ id: "r-tail", status: "completed" }],
      messages: [{ role: "assistant", runId: "r-tail", text: fullText }],
      turnItems: [],
      bgWorkRunning: false,
    });

    expect(extracted.lastAssistantText).toHaveLength(500);
    expect(extracted.lastAssistantText).toBe(fullText.slice(-500));
    expect(extracted.lastAssistantText.endsWith(tail)).toBe(true);
    expect(extracted.lastAssistantText.startsWith("TOP_HEADER_")).toBe(false);
  });
});
