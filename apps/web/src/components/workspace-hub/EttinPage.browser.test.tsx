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
});
