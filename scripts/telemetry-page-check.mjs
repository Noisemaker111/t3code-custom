#!/usr/bin/env node
// Fails a telemetry page that hides what we collect or leaves the screen empty while there is data.
// The list of signals comes from the live feeds, so a new field fails here until it has a home.
//
//   node scripts/telemetry-page-check.mjs --base http://127.0.0.1:<webPort> --base-dir <dev .t3>
//     [--repo <checkout serving --base>] [--themes dark,light]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { inspect, settled, sweep } from "./wall-page-inspect.mjs";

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
const files =
  process.env.T3_TELEMETRY_DIR ??
  NodePath.join(NodeOS.homedir(), ".local/share/fleet-telemetry/out");
const themes = (args.get("themes") ?? "dark").split(",");
const { chromium } = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"))(
  "playwright-core",
);

const feed = (name) => JSON.parse(NodeFS.readFileSync(NodePath.join(files, name), "utf8"));
const report = feed("report.json");
const series = feed("series.json");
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
// by the server, keeping the spikes, before it reaches the page.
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
