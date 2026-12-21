import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import type { FleetProjectsResponse } from "./hubApi";
import { FleetProjectsPanel } from "./FleetProjectsPanel";

const now = "2026-12-21T18:00:00.000Z";

function project(
  name: string,
  byEvent: Record<string, number>,
  countLastHour: number,
  health: FleetProjectsResponse["projects"][number]["health"],
): FleetProjectsResponse["projects"][number] {
  const count = Object.values(byEvent).reduce((a, n) => a + n, 0);
  return {
    project: name,
    kind: "cli",
    installed: true,
    events: {
      count,
      countLastHour,
      lastAt: now,
      byEvent,
      recent: [{ ts: now, event: Object.keys(byEvent)[0]!, note: "" }],
    },
    git: { branch: "main", lastCommitAt: now, lastCommitSubject: "ship it", dirtyLines: 0 },
    door: null,
    health,
  };
}

describe("FleetProjectsPanel", () => {
  it("shows every project's activity, which ones emit real events, and live health", async () => {
    const body: FleetProjectsResponse = {
      generatedAt: now,
      summaryGeneratedAt: now,
      storeEvents: 44,
      projects: [
        project("quiet-notes", { heartbeat: 1 }, 0, null),
        project("busy-hub", { heartbeat: 1, "http.request": 40, "hub.start": 2 }, 42, {
          configured: true,
          ok: true,
          status: 200,
          ms: 12,
          error: null,
        }),
        project("down-daemon", { "daemon.start": 1 }, 1, {
          configured: true,
          ok: false,
          status: null,
          ms: 1200,
          error: "connect refused",
        }),
      ],
    };
    using _storage = { [Symbol.dispose]: () => localStorage.clear() };
    using _fetch = stubGlobal("fetch", async () => {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await using _screen = await render(<FleetProjectsPanel refreshKey={0} />);

    await expect.element(page.getByText("Every project (3)")).toBeInTheDocument();
    await expect.element(page.getByText("2 heartbeat only so far")).not.toBeInTheDocument();
    await expect.element(page.getByText("1 heartbeat only so far")).toBeInTheDocument();
    await expect.element(page.getByText("up 12ms")).toBeInTheDocument();
    await expect.element(page.getByText("down", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("http.request 40 · hub.start 2")).toBeInTheDocument();
    const rows = page
      .getByRole("row")
      .elements()
      .map((r) => r.textContent ?? "");
    // Busiest first: rows sort by last-hour events.
    expect(rows[1]).toContain("busy-hub");
    expect(rows[3]).toContain("quiet-notes");
  });
});
