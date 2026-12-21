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
  retired: [],
  ...over,
});

const site = (up: boolean): NonNullable<Project["uptime"]> => ({
  up,
  since: now,
  lastProbeAt: now,
  targets: [{ name: "site.example", up, detail: up ? "HTTP 200" : "timed out" }],
  windows: {
    "24h": { pct: up ? 100 : 75, watchedSeconds: 1800, complete: false },
    "7d": { pct: up ? 100 : 75, watchedSeconds: 1800, complete: false },
    "30d": { pct: up ? 100 : 75, watchedSeconds: 1800, complete: false },
  },
  outages: up
    ? []
    : [{ target: "site.example", start: now, end: null, seconds: 900, reason: "timed out" }],
  foundDown: [],
});

const serve = (projects: Project[]) => {
  const body: FleetReportResponse = { generatedAt: now, proberAt: now, notes: [], projects };
  localStorage.clear();
  return stubGlobal("fetch", async () => {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
};

describe("FleetProjectsPanel", () => {
  it("shows percentiles, uptime, the reason where neither applies, and outages on demand", async () => {
    const body: FleetReportResponse = {
      generatedAt: now,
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
    // The project that is down leads, and repos outside T3 wait behind their own filter.
    expect(page.getByRole("row").elements()[1]?.textContent).toContain("shop");
    await expect.element(page.getByText("old-demo")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "shop", exact: true }).click();
    await expect
      .element(page.getByText("Outages, last 30 days", { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByText("15m", { exact: false })).toBeInTheDocument();
  });

  it("greys a barely watched window and says how little it rests on", async () => {
    using _fetch = serve([project("shop", { uptime: site(false) })]);
    await using _screen = await render(<FleetProjectsPanel refreshKey={0} />);

    await expect.element(page.getByText("75.0% · 30m of 24h watched")).toBeInTheDocument();
  });

  it("tells already-down and retired apart from an outage", async () => {
    using _fetch = serve([
      project("cold-site", {
        uptime: {
          ...site(false),
          outages: [],
          foundDown: [{ target: "cold.example", since: now, until: null, reason: "HTTP 404" }],
        },
      }),
      project("dead-demo", {
        retired: [{ address: "dead.example", why: "404" }],
        reasons: { uptime: "Retired: dead.example answered 404.", latency: "Retired." },
      }),
    ]);
    await using _screen = await render(<FleetProjectsPanel refreshKey={0} />);

    await expect
      .element(page.getByText("cold.example: already down when watching began", { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByText("retired", { exact: true })).toBeInTheDocument();
  });

  it("gives a flagged operation its own row beside the key one", async () => {
    using _fetch = serve([
      project("shop", {
        latency: [
          { op: "requests (shop)", source: "Cloudflare", lastAt: now, windows: { "24h": stats } },
          {
            op: "production API requests",
            source: "Cloudflare",
            lastAt: now,
            windows: { "24h": stats },
            row: true,
          },
        ],
      }),
    ]);
    await using _screen = await render(<FleetProjectsPanel refreshKey={0} />);

    await expect.element(page.getByText("production API requests")).toBeInTheDocument();
  });
});
