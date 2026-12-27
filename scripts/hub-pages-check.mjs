#!/usr/bin/env node
// Checks Token Control and the new-thread dashboard against PAGES and layout rules.
//   node scripts/hub-pages-check.mjs --base <webUrl> --base-dir <dev .t3> [--themes a,b] [--shots <dir>]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { inspect, settled, sweep } from "./wall-page-inspect.mjs";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2)
  args.set(process.argv[i].slice(2), process.argv[i + 1]);
const base = args.get("base");
const baseDir = args.get("base-dir");
if (!base || !baseDir) {
  console.error("usage: hub-pages-check.mjs --base <url> --base-dir <dir> [--shots <dir>]");
  process.exit(2);
}
const repo = NodePath.resolve(NodePath.join(import.meta.dirname, ".."));
const themes = (args.get("themes") ?? "dark").split(",");
const onlyPages = args.get("pages") ? new Set(args.get("pages").split(",")) : null;
const shots = args.get("shots");
if (shots) NodeFS.mkdirSync(shots, { recursive: true });
const { chromium } = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"))(
  "playwright-core",
);

const has = (list) => Boolean(list?.length);

// Each page: the address, the fields T3 sends, and the views with what each must show.
const PAGES = {
  tokens: {
    path: "/token-control",
    fields: ["limits", "history", "work"],
    views: (d) => {
      const { work } = d;
      const all = {
        "tokens.limits": true,
        "tokens.figures": true,
        "tokens.daily": has(d.history.byDay),
        "tokens.cost": has(d.history.byDay),
        "tokens.pools": has(d.limits),
        "tokens.models": has(d.history.byModel),
        "tokens.timeline": has(work.timeline),
        "tokens.projects": has(work.projects),
        "tokens.stages": has(work.stages),
        "tokens.tools": has(work.toolStats),
        "tokens.leads": has(work.leads),
        "tokens.hotspots": has(work.hotspots),
        "tokens.loops": has(work.repeatedLoops),
        "tokens.failures": has(work.failureFamilies),
        "tokens.waits": has(work.waitSmells),
        "tokens.slowest": has(work.slowestItems),
        "tokens.thoughts": true,
        "tokens.phrases": has(work.phraseOutliers),
        "tokens.reliability": has(work.models),
        "tokens.traces": has(work.recentItems),
      };
      const views = [{ name: "all", expect: all }];
      const pool = d.limits.find((p) => has(p.windows));
      if (pool)
        views.push({
          name: "pool",
          open: pool.name,
          expect: { "tokens.limitFigures": true, "tokens.windows": true },
        });
      return views;
    },
  },
  home: {
    path: "/",
    fields: ["limits", "history", "work", "threads", "web"],
    // The strip sits under the composer, whose screen is blank above it by design.
    spacious: true,
    views: (d) => [
      {
        name: "all",
        expect: {
          "home.figures": true,
          "home.threads": has(d.threads),
          "home.pools": has(d.limits),
          "home.tokens": has(d.history.byDay),
          "home.cost": has(d.history.byDay),
          "home.activity": has(d.work.timeline),
          "home.failed": Boolean(d.work.timeline.some((t) => t.failedCommands)),
          "home.stages": has(d.work.stages),
          "home.leads": has(d.work.leads),
          "home.loops": has(d.work.repeatedLoops),
          "home.sites": has(d.web?.sites),
          "home.requests": has(d.web?.days),
          "home.views": has(d.web?.days),
          "home.workers": has(d.web?.workers),
          "home.projects": has(d.work.projects),
        },
      },
    ],
  },
};

const EMPTY_LIMIT = 0.2;
const NODE_LIMIT = 20_000;
const failures = [];
const data = {};
console.log("launching chromium");
const browser = await chromium.launch();
console.log("minting pair token");
const printed = NodeChildProcess.execFileSync(
  process.execPath,
  ["apps/server/src/bin.ts", "pair", "--base-dir", NodePath.resolve(baseDir)],
  { cwd: repo, encoding: "utf8", timeout: 60_000 },
);
const token = /token=([A-Z0-9]+)/.exec(printed)?.[1];
if (!token) throw new Error("could not mint a sign-in token for the dev server");
console.log(`signing in at ${base}/pair`);
const context = await browser.newContext();
const login = await context.newPage();
await login.goto(`${base}/pair#token=${token}`);
await login.waitForURL((url) => !url.pathname.startsWith("/pair"), { timeout: 60_000 });
const state = await context.storageState();
for (const [name, page] of Object.entries(PAGES)) {
  const response = await context.request.get(`${base}/api/pages/${name}?days=7`);
  if (!response.ok()) throw new Error(`${response.status()} for ${name}`);
  data[name] = (await response.json()).full;
  for (const key of Object.keys(data[name]))
    if (!page.fields.includes(key)) failures.push({ kind: "unmapped", where: name, what: key });
}
await context.close();
console.log("signed in");

const shown = new Set();
const needed = new Set();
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
    const tab = await ctx.newPage();
    const errors = [];
    tab.on("pageerror", (error) => {
      errors.push(error.message);
      console.log(`  [pageerror ${theme} ${device}] ${error.message}`);
    });
    for (const [name, page] of Object.entries(PAGES)) {
      if (onlyPages && !onlyPages.has(name)) continue;
      for (const view of page.views(data[name])) {
        const where = `${theme} ${device} ${name} ${view.name}`;
        const t0 = Date.now();
        await tab.goto(base + page.path);
        const first = Object.keys(view.open ? {} : view.expect)[0];
        const ready = first ? `[data-signal="${first}"]` : `[data-wall]`;
        let ok = await tab.waitForSelector(ready, { state: "attached", timeout: 20_000 }).then(
          () => true,
          () => false,
        );
        if (!ok && name === "home") {
          await tab.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
          console.log(`  [${where}] initial url=${tab.url()}; clicking Dashboard/New thread`);
          const dash = tab.getByRole("button", { name: /^Dashboard$/ });
          if (
            !(await dash
              .first()
              .isVisible()
              .catch(() => false))
          ) {
            const trigger = tab.locator('[data-sidebar="trigger"]:visible');
            if (await trigger.count()) {
              await trigger
                .first()
                .click({ timeout: 5_000 })
                .catch(() => {});
              await dash
                .first()
                .waitFor({ state: "visible", timeout: 5_000 })
                .catch(() => {});
            }
          }
          if (
            await dash
              .first()
              .isVisible()
              .catch(() => false)
          )
            await dash
              .first()
              .click({ timeout: 5_000 })
              .catch(() => {});
          else await tab.goto(`${base}/`).catch(() => {});
          ok = await tab.waitForSelector(ready, { state: "attached", timeout: 15_000 }).then(
            () => true,
            () => false,
          );
          if (!ok) {
            const sample = await tab
              .evaluate(() => ({
                url: location.href,
                text: document.body.innerText.slice(0, 200),
              }))
              .catch(() => null);
            console.log(`  [timeout ${where}] waiting for ${ready} ${JSON.stringify(sample)}`);
          }
        } else if (!ok) {
          console.log(`  [timeout ${where}] waiting for ${ready} url=${tab.url()}`);
        }
        if (view.open) {
          // On a phone the list is the first screen, so the row is there on both.
          const row =
            name === "compute"
              ? tab.locator('[data-signal="compute.places"] button', {
                  hasText: placeLabel(view.open),
                })
              : tab.locator('[data-signal="tokens.limits"] button', { hasText: view.open });
          await row
            .first()
            .click({ timeout: 15_000 })
            .catch(() => failures.push({ kind: "no-row", where, what: view.open }));
        }
        await tab.waitForFunction(settled, null, { polling: 200, timeout: 15_000 }).catch(() => {});
        const seen = await tab.evaluate(inspect);
        console.log(
          `  [${where}] ${Date.now() - t0}ms nodes=${seen.nodes} signals=${seen.signals.length} empty=${Math.round(seen.empty * 100)}%`,
        );
        if (shots) await tab.screenshot({ path: NodePath.join(shots, `${slug(where)}.png`) });
        if (seen.nodes > NODE_LIMIT)
          failures.push({ kind: "heavy", where, what: `${seen.nodes} elements on opening` });
        const all = await tab.evaluate(sweep);
        for (const [id, expected] of Object.entries(view.expect)) {
          // A phone shows the list or the detail, never both.
          if (!expected) continue;
          const listOnly = device === "phone" && !view.open && name !== "home";
          needed.add(id);
          if (all.signals.includes(id)) shown.add(id);
          else if (!listOnly) failures.push({ kind: "hidden", where, what: id });
        }
        if (device === "phone" && !view.open && (name === "tokens" || name === "compute")) {
          const everything = tab.getByRole("button", {
            name: name === "tokens" ? /^Everything/ : /^All machines/,
          });
          await everything
            .first()
            .click({ timeout: 10_000 })
            .catch(() => {});
          await tab
            .waitForFunction(settled, null, { polling: 200, timeout: 30_000 })
            .catch(() => {});
          const detail = await tab.evaluate(inspect);
          if (shots)
            await tab.screenshot({ path: NodePath.join(shots, `${slug(where)}-detail.png`) });
          const rest = await tab.evaluate(sweep);
          for (const [id, expected] of Object.entries(view.expect)) {
            if (!expected) continue;
            if (rest.signals.includes(id)) shown.add(id);
            else if (!all.signals.includes(id)) failures.push({ kind: "hidden", where, what: id });
          }
          report(where, detail, page);
        }
        report(where, seen, page);
      }
    }
    for (const what of new Set(errors))
      failures.push({ kind: "error", where: `${theme} ${device}`, what });
    await ctx.close();
  }
}
await browser.close();

function placeLabel(id) {
  if (id.includes("68e543")) return "Contabo";
  if (id.includes("fc7e4c") || id === "vps") return "dev-box";
  if (id.includes("pc-sandbox")) return "Jon's PC (Sandbox)";
  return id.includes("pc") ? "Jon's PC" : id;
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

function report(where, seen, page) {
  if (!page.spacious && seen.empty > EMPTY_LIMIT)
    failures.push({
      kind: "empty",
      where,
      what: `${Math.round(seen.empty * 100)}% of the screen is one blank block`,
    });
  if (seen.sideways) failures.push({ kind: "overflow", where, what: "scrolls sideways" });
  for (const kind of ["contrast", "overlap", "cut"]) {
    const list = seen[kind];
    if (list.length)
      failures.push({
        kind,
        where,
        what: `${list.length}: ${[...new Set(list)].slice(0, 4).join("; ")}`,
      });
  }
}

for (const [kind, list] of Map.groupBy(failures, (f) => f.kind)) {
  console.log(`\n${kind}: ${list.length}`);
  for (const f of list.slice(0, 20)) console.log(`  ${f.where}: ${f.what}`);
  if (list.length > 20) console.log(`  … ${list.length - 20} more`);
}
const never = [...needed].filter((id) => !shown.has(id));
console.log(`\ncollected signals shown: ${needed.size - never.length}/${needed.size}`);
if (never.length) console.log(`never shown: ${never.join(", ")}`);
console.log(failures.length ? `FAIL: ${failures.length} problems` : "PASS");
process.exit(failures.length ? 1 : 0);
