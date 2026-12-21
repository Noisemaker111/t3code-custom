import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import type { FleetReportResponse } from "./hubApi";
import { FleetProjectsPanel } from "./FleetProjectsPanel";

type Project = FleetReportResponse["projects"][number];

const now = "2026-12-21T18:00:00.000Z";
const stats = {
  n: 1200,
  errors: 12,
  errorRate: 0.01,
  perHour: 50,
  p25: 4,
  p50: 13,
  p90: 180,
  p99: 1300,
  max: 18000,
};

const project = (name: string, over: Partial<Project>): Project => ({
  project: name,
  repo: null,
  inT3: true,
  latency: [],
  uptime: null,
  deploy: null,
  usage: [],
  errors: [],
  spend: [],
  reasons: {},
  ...over,
});

const site = (up: boolean): NonNullable<Project["uptime"]> => ({
  up,
  since: now,
  lastProbeAt: now,
  targets: [{ name: "site.example", up, detail: up ? "HTTP 200" : "timed out" }],
  windows: {
    "24h": { pct: up ? 100 : 75, watchedSeconds: 3600 },
    "7d": { pct: up ? 100 : 75, watchedSeconds: 3600 },
    "30d": { pct: up ? 100 : 75, watchedSeconds: 3600 },
  },
  outages: up
    ? []
    : [{ target: "site.example", start: now, end: null, seconds: 900, reason: "timed out" }],
});

describe("FleetProjectsPanel", () => {
  it("shows percentiles, uptime, the reason where neither applies, and outages on demand", async () => {
    const body: FleetReportResponse = {
      generatedAt: new Date().toISOString(),
      proberAt: now,
      notes: [],
      projects: [
        project("notes", {
          reasons: { latency: "Notes only; nothing runs.", uptime: "Nothing stays up." },
        }),
        project("shop", {
          latency: [
            { op: "requests (shop)", source: "Cloudflare", lastAt: now, windows: { "24h": stats } },
          ],
          uptime: site(false),
        }),
        project("old-demo", { inT3: false, uptime: site(true) }),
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

    await expect.element(page.getByText("requests (shop)")).toBeInTheDocument();
    await expect.element(page.getByText("1.3s", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("Notes only; nothing runs.")).toBeInTheDocument();
    await expect.element(page.getByText("Nothing stays up.")).toBeInTheDocument();
    await expect.element(page.getByText("75.0% · 75.0% · 75.0%")).toBeInTheDocument();
    // The project that is down leads, and repos outside T3 wait behind their own filter.
    expect(page.getByRole("row").elements()[1]?.textContent).toContain("shop");
    await expect.element(page.getByText("old-demo")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "shop", exact: true }).click();
    await expect
      .element(page.getByText("Outages, last 30 days", { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByText("15m", { exact: false })).toBeInTheDocument();
  });
});
