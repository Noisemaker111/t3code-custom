import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: <T,>(select: (settings: { jonLabsEnabled: { ettin: boolean } }) => T) =>
    select({ jonLabsEnabled: { ettin: true } }),
  usePrimarySettingsAvailable: () => true,
  useUpdatePrimarySettings: () => () => {},
}));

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

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("EttinPage", () => {
  // The hub answers a plain request from a snapshot that can predate an Ettin restart.
  it("shows Ettin's live health on first open, not a snapshot from before a restart", async () => {
    const stale = status(false, "2026-12-21T16:00:00.000Z");
    localStorage.setItem("t3hub:v2:/api/ettin/status", JSON.stringify({ v: stale, at: 0 }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const fresh = String(input).includes("refresh=1");
      return new Response(
        JSON.stringify(fresh ? status(true, "2026-12-21T18:00:00.000Z") : stale),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await using _screen = await render(<EttinPage />);

    await expect.element(page.getByText("Healthy")).toBeInTheDocument();
    expect(page.getByText("ettin-serve isn't responding.").query()).toBeNull();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("refresh=1");
  });
});
