import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import { EttinPage } from "./EttinPage";

function status(ok: boolean, fetchedAt: string) {
  return {
    fetchedAt,
    health: {
      ok,
      uptimeSec: 60,
      heads: {
        routeLoaded: ok,
        taskSizerLoaded: ok,
        rerankerLoaded: ok,
        sideLaneLoaded: ok,
        unifiedProfilerLoaded: ok,
      },
    },
    dashboard: { available: false, sizeBytes: 0, updatedAt: null },
    routing: { available: true, driftCounts: [], complexityCounts: [], recentRoutes: [] },
  };
}

describe("EttinPage", () => {
  // The hub answers a plain request from a snapshot that can predate an Ettin restart.
  it("shows Ettin's live health on first open, not a snapshot from before a restart", async () => {
    const stale = status(false, "2026-12-21T16:00:00.000Z");
    using _storage = { [Symbol.dispose]: () => localStorage.clear() };
    localStorage.setItem("t3hub:v2:/api/ettin/status", JSON.stringify({ v: stale, at: 0 }));
    const requested: string[] = [];
    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const body = url.includes("refresh=1") ? status(true, "2026-12-21T18:00:00.000Z") : stale;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await using _screen = await render(<EttinPage />);

    await expect.element(page.getByText("Healthy")).toBeInTheDocument();
    expect(page.getByText("ettin-serve isn't responding.").query()).toBeNull();
    expect(requested[0]).toContain("refresh=1");
  });

  it("answers what each decision picked, why, what it cost and whether it worked", async () => {
    const fetchedAt = "2026-12-21T18:00:00.000Z";
    const body = status(true, fetchedAt);
    body.routing.recentRoutes = [
      {
        decision_id: "done",
        ts: "2026-12-21T17:50:00.000Z",
        chosen_provider: "muse",
        chosen_model: "muse/muse-ember-1.1",
        chosen_effort: "max",
        outcome: "completed",
        prompt_preview: "Read-only survey",
        gross_uncached: 7164,
        output_tok: 596,
        wall_ms: 59_885,
        why: [
          "learned routing intent: Support",
          "effort max",
          "executionMode=subagent (support work)",
          "General: AA 60 intelligence, 50 engineering, 40 ops at max; paced cost per completion",
        ],
      },
      {
        decision_id: "silent",
        ts: "2026-12-20T18:00:00.000Z",
        chosen_provider: "codex",
        chosen_model: "gpt-6.2-sol",
        chosen_effort: "high",
        outcome: null,
        prompt_preview: "A brief that never reported back",
      },
    ] as never;
    using _storage = { [Symbol.dispose]: () => localStorage.clear() };
    using _fetch = stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await using _screen = await render(<EttinPage />);

    await expect
      .element(page.getByText("Why: Support · paced cost per completion"))
      .toBeInTheDocument();
    await expect.element(page.getByText("59.9s · 7.8K tokens")).toBeInTheDocument();
    await expect.element(page.getByText("Done")).toBeInTheDocument();
    await expect.element(page.getByText("No result")).toBeInTheDocument();
    expect(page.getByText("Running").query()).toBeNull();
  });

  it("renders model tiers with jobs, live limits, reset time, unknown state, and today's share", async () => {
    const body = {
      ...status(true, "2026-12-21T23:30:00.000Z"),
      modelTiers: {
        available: true,
        generatedAt: "2026-12-21T23:30:00.000Z",
        todayTotalTurns: 100,
        tiers: [
          {
            model: "muse-ember-1.1",
            displayName: "Muse Ember 1.1",
            provider: "opencode",
            slug: "muse/muse-ember-1.1",
            tier: "quick_ask",
            job: "Quick asks",
            account: "ember-vertex",
            limitStatus: "ok",
            remainingPct: 56.1,
            usedPct: 43.9,
            creditsRemainingUsd: 89.45,
            resetsAt: null,
            observedAt: "2026-12-21T23:29:50.000Z",
            ageSec: 10,
            source: "ember-health.json + gcp-status.json",
            todayTurns: 20,
            todaySharePct: 20.0,
          },
          {
            model: "gemini-helium",
            displayName: "Gemini Helium",
            provider: "antigravity",
            slug: "gemini-helium",
            tier: "normal_worker",
            job: "Normal workers & helpers",
            account: "agy-gemini",
            limitStatus: "ok",
            remainingPct: 98.7,
            usedPct: 1.3,
            creditsRemainingUsd: null,
            resetsAt: "2026-12-28T22:02:21Z",
            observedAt: "2026-12-21T23:29:00.000Z",
            ageSec: 60,
            source: "agy usage --json",
            todayTurns: 50,
            todaySharePct: 50.0,
          },
          {
            model: "claude-opus-5-6",
            displayName: "Claude Opus 5.6",
            provider: "claudeAgent",
            slug: "claude-opus-5-6",
            tier: "hq_only",
            job: "HQ only",
            account: "claude",
            limitStatus: "stale",
            remainingPct: null,
            usedPct: null,
            creditsRemainingUsd: null,
            resetsAt: null,
            observedAt: "2026-12-21T15:00:00.000Z",
            ageSec: 30_600,
            source: "history.jsonl",
            todayTurns: 10,
            todaySharePct: 10.0,
          },
        ],
      },
    };
    using _storage = { [Symbol.dispose]: () => localStorage.clear() };
    using _fetch = stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await using _screen = await render(<EttinPage />);

    await expect.element(page.getByText("Model tiers & limits")).toBeInTheDocument();
    await expect.element(page.getByText("Muse Ember 1.1")).toBeInTheDocument();
    await expect.element(page.getByText("Quick asks")).toBeInTheDocument();
    await expect.element(page.getByText("Gemini Helium")).toBeInTheDocument();
    await expect.element(page.getByText("99% left")).toBeInTheDocument();
    await expect.element(page.getByText("Claude Opus 5.6")).toBeInTheDocument();
    await expect.element(page.getByText("HQ only")).toBeInTheDocument();
    await expect.element(page.getByText("Unknown (stale)")).toBeInTheDocument();
    await expect.element(page.getByText("50.0% today (50 turns)")).toBeInTheDocument();
  });
});
