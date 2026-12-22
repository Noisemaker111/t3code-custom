#!/usr/bin/env node
// Fails a telemetry page that hides what we collect or leaves the screen empty while there is data.
// The list of signals comes from the live feeds, so a new field fails here until it has a home.
//
//   node scripts/telemetry-page-check.mjs --base http://127.0.0.1:<webPort> --base-dir <dev .t3>
//     [--repo <checkout serving --base>] [--hub http://127.0.0.1:3775] [--themes dark,light]
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2)
  args.set(process.argv[i].slice(2), process.argv[i + 1]);
const base = args.get("base");
const baseDir = args.get("base-dir");
if (!base || !baseDir) {
  console.error("usage: telemetry-page-check.mjs --base <url> --base-dir <dir> [--themes a,b]");
  process.exit(2);
}
const repo = NodePath.resolve(args.get("repo") ?? NodePath.join(import.meta.dirname, ".."));
const hub = args.get("hub") ?? "http://127.0.0.1:3775";
const themes = (args.get("themes") ?? "dark").split(",");
const { chromium } = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"))(
  "playwright-core",
);

const feed = async (path) => (await fetch(hub + path)).json();
const report = await feed("/api/telemetry/fleet-report");
const series = await feed("/api/telemetry/fleet-series");
const cf = series.cloudflare ?? { workers: [], sites: [], rum: [] };

const AXIS = "axis or bucket edges of other signals";
const NAME = "the project's name or grouping";
const FIELDS = [
  [/^report\.(generatedAt|notes|proberAt|proberCpuSecondsPerHour)$/, "freshness"],
  [/^report\.projects\.(project|repo|inT3)$/, { skip: NAME }],
  [/^report\.projects\.latency\.row$/, { skip: "marks the op HQ's own table leads with" }],
  [/^report\.projects\.latency\.windows\.\w+\.perHour$/, { skip: "n divided by the window" }],
  [/^report\.projects\.latency\.(lastAt|op|source)$/, "latency.ops"],
  [/^report\.projects\.latency\.windows/, "latency.windows"],
  [/^report\.projects\.uptime\.windows/, "uptime.windows"],
  [/^report\.projects\.uptime\.outages/, "outages"],
  [/^report\.projects\.uptime\.foundDown/, "uptime.foundDown"],
  [
    /^report\.projects\.uptime\.targets\.kind$/,
    { skip: "how it is probed; detail says what answered" },
  ],
  [/^report\.projects\.uptime\./, "uptime.targets"],
  [/^report\.projects\.uptime$/, { skip: "null when nothing is probed" }],
  [/^report\.projects\.retired/, "retired"],
  [/^report\.projects\.deploy/, "deploy.last"],
  [/^report\.projects\.usage/, "usage.counts"],
  [/^report\.projects\.errors/, "errors.kinds"],
  [/^report\.projects\.spend/, "spend.daily"],
  [/^report\.projects\.reasons/, "missing"],
  [/^report\.projects\.latency$|^report\.projects$/, { skip: "empty list" }],
  [/^series\.(hourStart|days|bins)$/, { skip: AXIS }],
  [/^series\.(generatedAt|notes)$/, "freshness"],
  [/^series\.cloudflare\.fetchedAt$/, "freshness"],
  [/^series\.cloudflare\.hourStart$/, { skip: AXIS }],
  [/^series\.spend\.tokens$/, "spend.tokens"],
  [/^series\.spend\./, "spend.daily"],
  [/^series\.projects\.project$/, { skip: NAME }],
  [/^series\.projects\.(ops|probes)$/, { skip: "empty list" }],
  [/^series\.projects\.ops\.hist$/, "latency.histogram"],
  [/^series\.projects\.ops\.(p50|p90|p99)$/, "latency.hourly"],
  [/^series\.projects\.ops\./, "volume.hourly"],
  [/^series\.projects\.probes\.kind$/, { skip: "how it is probed" }],
  [/^series\.projects\.probes\./, "probes.hourly"],
  [/^series\.projects\.events/, "events.recent"],
  [/^series\.projects\.commits$/, "commits.daily"],
  [/^series\.projects\.checks/, "checks.daily"],
  [/^series\.projects\.jobs\.hosts$/, "jobs.hosts"],
  [/^series\.projects\.jobs/, "jobs.daily"],
  [/^series\.projects\.agentTasks\.models$/, "agent.models"],
  [/^series\.projects\.agentTasks/, "agent.daily"],
  [/^series\.cloudflare\.workers\.(dayN|dayErr)$/, "worker.daily"],
  [/^series\.cloudflare\.workers\.(n|err)$/, "volume.hourly"],
  [/^series\.cloudflare\.workers\.(p50|p90|p99)$/, "latency.hourly"],
  [/^series\.cloudflare\.workers\.deploys$/, "deploy.history"],
  [
    /^series\.cloudflare\.workers\.(deployedAt|observability|logpush|cpuP50|cpuP99|subrequests)$/,
    "worker.meta",
  ],
  [/^series\.cloudflare\.workers\./, "worker.list"],
  [/^series\.cloudflare\.sites\.edge\.(\w+)/, (m) => `edge.${m[1]}`],
  [/^series\.cloudflare\.sites\.hourly/, "site.hourly"],
  [/^series\.cloudflare\.sites\.(bytes|cachedBytes)$/, "site.bytes"],
  [/^series\.cloudflare\.sites\.(e4|e5)$/, "site.status"],
  [/^series\.cloudflare\.sites\.threats$/, "site.threats"],
  [/^series\.cloudflare\.sites\.countries$/, "site.countries"],
  [/^series\.cloudflare\.sites\.(requests|pageViews|uniques)$/, "site.daily"],
  [/^series\.cloudflare\.sites\./, "site.list"],
  [
    /^series\.cloudflare\.rum\.(referrers|pages|countries|devices|browsers|systems)$/,
    (m) => `rum.${m[1]}`,
  ],
  [/^series\.cloudflare\.rum\.vitals/, "rum.vitals"],
  [/^series\.cloudflare\.rum\.speed/, "rum.speed"],
  [/^series\.cloudflare\.rum\.loadP50$/, "rum.speedDaily"],
  [/^series\.cloudflare\.rum\./, "rum.daily"],
  [/^series\.cloudflare$/, { skip: "null when Cloudflare was not read" }],
];

// A week of hours is already fewer points than a chart has pixels. Longer history has to be thinned
// by the hub, keeping the spikes, before it reaches the page.
const MAX_POINTS = 200;
const long = new Map();

function leaves(value, path, out) {
  if (Array.isArray(value)) {
    if (typeof value[0] !== "object" && value.length > MAX_POINTS) long.set(path, value.length);
    // Ranked pairs and number columns are one field; lists of records are walked.
    if (value.some((v) => v && typeof v === "object" && !Array.isArray(v)))
      for (const v of value) leaves(v, path, out);
    else out.add(path);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) leaves(v, `${path}.${k}`, out);
  } else out.add(path);
  return out;
}

const fields = new Set();
const unmapped = [];
for (const path of leaves(series, "series", leaves(report, "report", new Set()))) {
  const hit = FIELDS.find(([pattern]) => pattern.test(path));
  if (!hit) unmapped.push(path);
  else if (typeof hit[1] === "string" || typeof hit[1] === "function") fields.add(path);
}

const regions = new Intl.DisplayNames(["en"], { type: "region" });
const words = {
  countries: (c) => (/^[A-Z]{2}$/.test(c) ? regions.of(c) : c),
  status: (c) => `HTTP ${c}`,
};
const sum = (list) => list.reduce((a, b) => a + (b ?? 0), 0);
const some = (list) => (list.length ? list : null);
const flag = (yes) => (yes ? [] : null);
const ranked = (list, map = (x) => x) =>
  some(
    list
      .flat()
      .map(([label]) => map(label))
      .filter(Boolean),
  );

function dataFor(name) {
  const all = name === null;
  const mine = (list) => (all ? list : list.filter((x) => x.project === name));
  const rep = mine(report.projects);
  const ser = mine(series.projects);
  const sites = mine(cf.sites);
  const rum = mine(cf.rum);
  const workers = mine(cf.workers);
  const up = rep.flatMap((r) => (r.uptime ? [r.uptime] : []));
  const ops = ser.flatMap((s) => s.ops);
  const spend = all || name === "t3code-custom" ? series.spend : [];
  return {
    freshness: flag(all),
    "latency.windows": flag(!all && rep.some((r) => r.latency.length)),
    "latency.ops": some(rep.flatMap((r) => r.latency.map((l) => l.op))),
    "latency.hourly": flag(
      !all && (ops.some((o) => o.p50.some((v) => v !== null)) || workers.length),
    ),
    "latency.histogram": flag(ops.some((o) => sum(o.hist) > 0)),
    "volume.hourly": flag(ops.some((o) => sum(o.n) > 0) || workers.some((w) => sum(w.n) > 0)),
    "uptime.windows": flag(!all && up.length),
    "uptime.targets": some(up.flatMap((u) => u.targets.map((t) => t.name))),
    "uptime.foundDown": flag(!all && up.some((u) => u.foundDown.length)),
    "probes.hourly": flag(ser.some((s) => s.probes.some((p) => sum(p.n) > 0))),
    outages: some(up.flatMap((u) => u.outages.map((o) => o.target))),
    "deploy.last": flag(!all && rep.some((r) => r.deploy)),
    "deploy.history": flag(workers.some((w) => w.deploys.length) || rep.some((r) => r.deploy)),
    "usage.counts": some(rep.flatMap((r) => r.usage.map((u) => u.label))),
    "errors.kinds": some(rep.flatMap((r) => r.errors.map((u) => u.label))),
    missing: flag(!all && rep.some((r) => Object.values(r.reasons).some(Boolean))),
    retired: some(all ? [] : rep.flatMap((r) => r.retired.map((x) => x.address))),
    "events.recent": flag(ser.some((s) => s.events.length)),
    "commits.daily": flag(ser.some((s) => sum(s.commits) > 0)),
    "checks.daily": flag(ser.some((s) => sum(s.checks.passed) + sum(s.checks.failed) > 0)),
    "jobs.daily": flag(ser.some((s) => sum(s.jobs.ok) + sum(s.jobs.failed) > 0)),
    "jobs.hosts": ranked(ser.map((s) => s.jobs.hosts)),
    "agent.daily": flag(ser.some((s) => sum(s.agentTasks.n) > 0)),
    "agent.models": ranked(ser.map((s) => s.agentTasks.models)),
    "spend.daily": flag(spend.some((p) => sum(p.usd) > 0)),
    "spend.tokens": flag(spend.some((p) => sum(p.tokens) > 0)),
    "worker.list": some(workers.filter((w) => sum(w.dayN) > 0).map((w) => w.name)),
    "worker.daily": flag(workers.some((w) => sum(w.dayN) > 0)),
    "worker.meta": flag(workers.some((w) => sum(w.dayN) > 0)),
    "site.list": some(sites.map((s) => s.zone)),
    "site.daily": flag(sites.some((s) => sum(s.requests) > 0)),
    "site.hourly": flag(sites.some((s) => sum(s.hourly?.requests ?? []) > 0)),
    "site.bytes": flag(sites.some((s) => sum(s.bytes) > 0)),
    "site.status": flag(sites.some((s) => sum(s.e4) + sum(s.e5) > 0)),
    "site.threats": flag(sites.some((s) => sum(s.threats) > 0)),
    "site.countries": ranked(
      sites.map((s) => s.countries),
      words.countries,
    ),
    ...Object.fromEntries(
      ["paths", "status", "cache", "countries", "devices", "browsers", "systems"].map((k) => [
        `edge.${k}`,
        ranked(
          sites.map((s) => s.edge[k]),
          words[k],
        ),
      ]),
    ),
    ...Object.fromEntries(
      ["referrers", "pages", "countries", "devices", "browsers", "systems"].map((k) => [
        `rum.${k}`,
        ranked(
          rum.map((r) => r[k]),
          words[k],
        ),
      ]),
    ),
    "rum.daily": flag(rum.some((r) => sum(r.loads) > 0)),
    "rum.vitals": flag(
      rum.some((r) => r.vitals && Object.values(r.vitals).some((v) => v !== null)),
    ),
    "rum.speed": flag(rum.some((r) => r.speed)),
    "rum.speedDaily": flag(rum.some((r) => r.loadP50.some((v) => v !== null))),
  };
}

/** All projects, then the fewest projects that between them hold every signal any project has. */
function subjects() {
  const each = report.projects.map((p) => ({ name: p.project, data: dataFor(p.project) }));
  const need = new Set(each.flatMap((e) => Object.keys(e.data).filter((k) => e.data[k])));
  const picked = [{ name: null, data: dataFor(null) }];
  while (need.size) {
    const best = each
      .map((e) => ({ e, gain: [...need].filter((k) => e.data[k]).length }))
      .toSorted((a, b) => b.gain - a.gain)[0];
    if (!best?.gain) break;
    picked.push(best.e);
    for (const k of Object.keys(best.e.data)) if (best.e.data[k]) need.delete(k);
  }
  return picked;
}

/** Runs in the browser: what is on screen, and how it is laid out. */
function inspect() {
  const main = document.querySelector("main") ?? document.body;
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && el.checkVisibility();
  };
  const signals = [
    ...new Set(
      [...main.querySelectorAll('[data-signal][data-filled="true"]')]
        .filter(shown)
        .map((el) => el.dataset.signal),
    ),
  ];
  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
  const backdrop = (el) => {
    const stack = [];
    for (let at = el; at; at = at.parentElement) {
      const c = rgba(getComputedStyle(at).backgroundColor);
      if (c[3] > 0) stack.push(c);
      if (c[3] >= 0.99) break;
    }
    let out = rgba(getComputedStyle(document.body).backgroundColor).slice(0, 3);
    for (const c of stack.toReversed()) out = over(c, out);
    return out;
  };
  const lum = ([r, g, b]) => {
    const f = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };

  // Only what is inside its scrollers right now counts as on screen.
  const clip = (el, rect) => {
    let { left, top, right, bottom } = rect;
    for (let at = el.parentElement; at; at = at.parentElement) {
      if (getComputedStyle(at).overflow === "visible") continue;
      const r = at.getBoundingClientRect();
      left = Math.max(left, r.left);
      top = Math.max(top, r.top);
      right = Math.min(right, r.right);
      bottom = Math.min(bottom, r.bottom);
    }
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, innerWidth);
    bottom = Math.min(bottom, innerHeight);
    return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
  };

  const texts = [];
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    const text = node.textContent.trim();
    if (!text || el.closest("title, option, .sr-only") || !shown(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      const box = clip(node, rect);
      if (box) texts.push({ el, text, box });
    }
  }

  const contrast = [];
  for (const { el, text } of texts) {
    if (el.closest("button:disabled")) continue;
    const bg = backdrop(el);
    const fg = over(rgba(getComputedStyle(el).color), bg);
    const [hi, lo] = [lum(fg), lum(bg)].toSorted((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    if (ratio < 3) contrast.push(`${text.slice(0, 40)} (${ratio.toFixed(1)}:1)`);
  }

  const overlap = [];
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      // A sticky header or a popover sits over scrolled rows on purpose.
      if (a.el.closest(".sticky, thead") !== b.el.closest(".sticky, thead")) continue;
      const x = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const y = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (x > 3 && y > 4) overlap.push(`${a.text.slice(0, 20)} × ${b.text.slice(0, 20)}`);
    }
  }

  // A label that ends in "…" still has to be mostly readable. A one-line summary that opens the
  // whole story on a click (a list row) is allowed to run out of room.
  const cut = [];
  for (const el of main.querySelectorAll("*")) {
    if (!shown(el) || !el.textContent.trim() || el.clientWidth === 0) continue;
    const style = getComputedStyle(el);
    if (style.overflowX !== "hidden" || el.scrollWidth <= el.clientWidth + 1) continue;
    if (el.closest(".sr-only, li")) continue;
    if (el.clientWidth / el.scrollWidth < 0.65) cut.push(el.textContent.trim().slice(0, 40));
  }

  // The largest blank rectangle in the content area, on a grid of 12px cells.
  const header = main.querySelector("header");
  const area = main.getBoundingClientRect();
  const top = header ? header.getBoundingClientRect().bottom : area.top;
  const CELL = 12;
  const cols = Math.floor((Math.min(area.right, innerWidth) - area.left) / CELL);
  const rows = Math.floor((Math.min(area.bottom, innerHeight) - top) / CELL);
  const ink = Array.from({ length: rows }, () => new Uint8Array(cols));
  const mark = (box) => {
    const x0 = Math.floor((box.left - area.left) / CELL);
    const x1 = Math.ceil((box.right - area.left) / CELL);
    const y0 = Math.floor((box.top - top) / CELL);
    const y1 = Math.ceil((box.bottom - top) / CELL);
    for (let y = Math.max(0, y0); y < Math.min(rows, y1); y++)
      ink[y].fill(1, Math.max(0, x0), Math.min(cols, x1));
  };
  for (const t of texts) mark(t.box);
  for (const el of main.querySelectorAll("svg, canvas, img, input, textarea, button, span")) {
    if (!shown(el)) continue;
    const drawn =
      /^(svg|canvas|img|input|textarea)$/i.test(el.tagName) ||
      rgba(getComputedStyle(el).backgroundColor)[3] > 0.02;
    const box = drawn && clip(el, el.getBoundingClientRect());
    if (box) mark(box);
  }
  let empty = 0;
  const heights = new Array(cols).fill(0);
  for (let y = 0; y < rows; y++) {
    const stack = [];
    for (let x = 0; x <= cols; x++) {
      if (x < cols) heights[x] = ink[y][x] ? 0 : heights[x] + 1;
      const h = x < cols ? heights[x] : 0;
      let start = x;
      while (stack.length && stack.at(-1)[1] >= h) {
        const [from, tall] = stack.pop();
        empty = Math.max(empty, tall * (x - from));
        start = from;
      }
      stack.push([start, h]);
    }
  }

  return {
    signals,
    text: main.innerText,
    contrast,
    overlap,
    cut,
    empty: empty / Math.max(1, rows * cols),
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    nodes: main.getElementsByTagName("*").length,
  };
}

/**
 * Runs in the browser: opens every "Show all" and walks every pane to its end, because the page
 * only lays out and draws what is near the screen. Returns everything it could show.
 */
async function sweep() {
  const main = document.querySelector("main") ?? document.body;
  const frame = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const signals = new Set();
  const words = [];
  const read = () => {
    for (const el of main.querySelectorAll('[data-signal][data-filled="true"]'))
      if (el.checkVisibility()) signals.add(el.dataset.signal);
    words.push(main.innerText);
  };
  for (const button of main.querySelectorAll("button"))
    if (/^Show all \d/.test(button.textContent.trim())) button.click();
  await frame();
  read();
  for (const box of main.querySelectorAll("*")) {
    if (box.scrollHeight <= box.clientHeight + 40) continue;
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    for (let top = 0; top < box.scrollHeight; top += box.clientHeight) {
      box.scrollTop = top;
      await frame();
      read();
    }
    box.scrollTop = 0;
  }
  return { signals: [...signals], text: words.join("\n") };
}

/** True once the page's words have stopped changing for a second. */
function settled() {
  const length = document.querySelector("main")?.innerText.length ?? 0;
  const last = (window.__settle ??= { length: -1, at: performance.now() });
  if (length !== last.length) {
    Object.assign(last, { length, at: performance.now() });
    return false;
  }
  return length > 0 && performance.now() - last.at > 1000;
}

const EMPTY_LIMIT = 0.2;
const NODE_LIMIT = 20_000;
const picked = subjects();
const browser = await chromium.launch();
const printed = NodeChildProcess.execFileSync(
  process.execPath,
  ["apps/server/src/bin.ts", "pair", "--base-dir", NodePath.resolve(baseDir)],
  { cwd: repo, encoding: "utf8" },
);
const token = /token=([A-Z0-9]+)/.exec(printed)?.[1];
if (!token) throw new Error("could not mint a sign-in token for the dev server");
const context = await browser.newContext();
const login = await context.newPage();
await login.goto(`${base}/pair#token=${token}`);
await login.waitForURL((url) => !url.pathname.startsWith("/pair"), { timeout: 60_000 });
const state = await context.storageState();
await context.close();

const failures = [];
const shownAnywhere = new Set();
const readable = new Set();
const loads = [];
// Any watched project's name on screen means the page has its data.
const marker = report.projects.find((p) => p.uptime)?.project ?? report.projects[0].project;

for (const theme of themes) {
  for (const [device, viewport] of [
    ["desktop", { width: 1600, height: 1000 }],
    ["phone", { width: 390, height: 844 }],
  ]) {
    const ctx = await browser.newContext({
      storageState: state,
      viewport,
      hasTouch: device === "phone",
      colorScheme: theme === "light" ? "light" : "dark",
    });
    await ctx.addInitScript((t) => {
      localStorage.setItem("t3code:theme", t);
      localStorage.setItem("t3code:theme-appearance-mode", t === "light" ? "light" : "dark");
      localStorage.setItem("t3code:theme-follow-system", "false");
    }, theme);
    const page = await ctx.newPage();
    for (const subject of picked) {
      const query = new URLSearchParams({ project: subject.name ?? "" });
      const started = Date.now();
      await page.goto(`${base}/telemetry?${query}`);
      await page
        .waitForFunction(
          (name) => document.querySelector("main")?.innerText.includes(name),
          subject.name ?? marker,
          { timeout: 30_000 },
        )
        .then(() => loads.push(Date.now() - started))
        .catch(() => {});
      await page.waitForFunction(settled, null, { polling: 200, timeout: 30_000 }).catch(() => {});
      const seen = await page.evaluate(inspect);
      const where = `${theme} ${device} ${subject.name ?? "all"}`;
      // Weighed before the sweep: opening a board must not build everything it could ever show.
      if (seen.nodes > NODE_LIMIT)
        failures.push({ kind: "heavy", where, what: `${seen.nodes} elements built on opening` });
      const all = await page.evaluate(sweep);
      const lower = all.text.toLowerCase();
      for (const id of all.signals) shownAnywhere.add(id);
      for (const [id, expected] of Object.entries(subject.data)) {
        if (!expected) continue;
        const legible = expected.some((w) => lower.includes(String(w).toLowerCase()));
        if (legible) readable.add(id);
        if (!all.signals.includes(id)) failures.push({ kind: "hidden", where, what: id });
        else if (expected.length && !legible)
          failures.push({
            kind: "unreadable",
            where,
            what: `${id}: none of its names are on screen`,
          });
      }
      if (Object.values(subject.data).some(Boolean) && seen.empty > EMPTY_LIMIT) {
        const share = Math.round(seen.empty * 100);
        failures.push({ kind: "empty", where, what: `${share}% of the screen is one blank block` });
      }
      if (seen.sideways)
        failures.push({ kind: "overflow", where, what: "the page scrolls sideways" });
      for (const kind of ["contrast", "overlap", "cut"]) {
        const list = seen[kind];
        if (!list.length) continue;
        const sample = [...new Set(list)].slice(0, 4).join("; ");
        failures.push({ kind, where, what: `${list.length}: ${sample}` });
      }
    }
    await ctx.close();
  }
}
await browser.close();

const needed = [...new Set(picked.flatMap((s) => Object.keys(s.data).filter((k) => s.data[k])))];
const never = needed.filter((id) => !shownAnywhere.has(id));
for (const path of unmapped) failures.push({ kind: "unmapped", where: "feed", what: path });
for (const [path, length] of long)
  failures.push({ kind: "unthinned", where: "feed", what: `${path}: ${length} points` });
for (const [kind, list] of Map.groupBy(failures, (f) => f.kind)) {
  console.log(`\n${kind}: ${list.length}`);
  for (const f of list.slice(0, 14)) console.log(`  ${f.where}: ${f.what}`);
  if (list.length > 14) console.log(`  … ${list.length - 14} more`);
}
const median = loads.toSorted((a, b) => a - b)[Math.floor(loads.length / 2)];
console.log(
  `\ncollected signals shown: ${needed.length - never.length}/${needed.length}` +
    ` (from ${fields.size} feed fields, ${picked.length} views)`,
);
console.log(`signals whose names are readable as text: ${readable.size}`);
if (never.length) console.log(`never shown: ${never.join(", ")}`);
console.log(`median time to data: ${median ?? "never"} ms`);
console.log(failures.length ? `FAIL: ${failures.length} problems` : "PASS");
process.exit(failures.length ? 1 : 0);
