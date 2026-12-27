// tools check: this PC
// tools: every tool we own, found on disk, described by its own header or README.
//   hq tools           installed commands, unlinked tool scripts and our repos
//   hq tools <word>    only what matches <word> in a name, path or header: run this before saying we lack a tool
//
// Nothing here lists a tool by hand. Reading thousands of scripts takes most of a second, so `hq refresh` runs
// `tools.ts --refresh` and the answer comes from what it kept; a word that finds nothing there is looked for on disk.
import { closeSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, settings } from "./settings.ts";

export type Tool = { name: string; desc: string; where: string; installed: boolean; text: string };

const head = (file: string, bytes = 4096): string => {
  const buf = Buffer.alloc(bytes);
  const fd = openSync(file, "r");
  try {
    return buf.toString("utf8", 0, readSync(fd, buf, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
};
const kind = (p: string) => {
  try {
    return statSync(p).isDirectory() ? "dir" : "file";
  } catch {
    return null;
  }
};
const list = (dir: string) => (kind(dir) === "dir" ? readdirSync(dir).sort() : []);

/** The comment block at the top of a source file, one entry per comment line, markers removed. */
export function headerLines(source: string): string[] {
  const out: string[] = [];
  let block = false;
  for (const raw of source.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#!") || /^@echo|^"use strict"/.test(l)) continue;
    const comment = block || /^(\/\/|\/\*|#(?!\[|include)|"""|--)/.test(l);
    if (!comment) break;
    if (l.startsWith("/*")) block = true;
    if (l.includes("*/")) block = false;
    const text = l.replace(/^(\/\/+!?|\/\*+|\*+\/?|#+|"""|--)\s?/, "").replace(/\*\/$/, "").trim();
    if (text) out.push(text);
  }
  return out;
}

export function describeSource(source: string, name: string): string {
  const lines = headerLines(source).filter((l) => !/^([\w-]+ )?check:|^compute:|^eslint|^@|^usage:?$/i.test(l));
  const own = new RegExp(`^[\`*]*${name.replace(/[^\w-]/g, "")}[\`*]*(\\.\\w+)?\\s*(:|—|–| - )\\s*`, "i");
  const named = lines.find((l) => own.test(l));
  return (named ? named.replace(own, "") : (lines[0] ?? "")).replace(/[`*]/g, "");
}

export function describeReadme(source: string): string {
  let fence = false;
  for (const raw of source.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith("```")) fence = !fence;
    else if (!fence && l && !/^(#|!\[|\[!|<|\||---|===|>\s*\[!)/.test(l)) return l.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*>]/g, "").trim();
  }
  return "";
}

/** A script, or a folder holding a tool: its own main file first, then its README. */
function describePath(p: string, name: string): { desc: string; text: string } | null {
  const k = kind(p);
  if (!k) return null;
  if (k === "file") {
    const src = head(p);
    return { desc: /readme\.md$/i.test(p) ? describeReadme(src) : describeSource(src, name), text: headerLines(src).join(" ") };
  }
  const base = path.basename(p);
  for (const f of ["src/main.blood", "README.md", `${base}.ts`, `${base}.mjs`, "src/main.ts"]) {
    const found = describePath(path.join(p, f), name);
    if (found?.desc) return found;
  }
  return { desc: "", text: "" };
}

export function discover(home = os.homedir()): { tools: Tool[]; repos: Tool[]; other: string[] } {
  const projects = path.join(home, "Projects");
  // The repo whose tools/ every machine shares, by the folder name it has under Projects.
  const shared = path.basename(expandHome(settings().toolsRepo ?? ""));
  const tac = shared ? path.join(projects, shared, "tools") : "";
  const applets = settings().applets;
  const short = (p: string) => p.replaceAll("\\", "/").replace(/^.*?\/Projects\//, "").replace(`${shared}/tools/`, "tac/");

  // Repos of our own: a real checkout (not a linked worktree) whose origin has the same owner as the shared tools repo's.
  const origin = (dir: string) => {
    if (kind(path.join(dir, ".git")) !== "dir") return null;
    return /\[remote "origin"\][^[]*?url\s*=\s*\S*?github\.com[:/]([\w-]+)\/([\w.-]+?)(?:\.git)?\s/.exec(readFileSync(path.join(dir, ".git", "config"), "utf8") + "\n");
  };
  const owner = shared ? origin(path.join(projects, shared))?.[1] : undefined;
  const byRepo = new Map<string, string>();
  for (const folder of list(projects)) {
    const o = origin(path.join(projects, folder));
    if (!o || o[1] !== owner) continue;
    if (!byRepo.has(o[2]) || folder.toLowerCase() === o[2].toLowerCase()) byRepo.set(o[2], folder);
  }
  const repos: Tool[] = [...byRepo].map(([repo, folder]) => {
    const readme = path.join(projects, folder, "README.md");
    const desc = kind(readme) ? describeReadme(head(readme)) : "";
    return { name: repo, desc, where: folder, installed: false, text: desc };
  });

  const tacNames = list(tac);
  const sourceFor = (name: string): string | null => {
    const under = name.replaceAll("-", "_");
    const stem = name.replace(/-(cli|daemon|mcp|hub|broker|router)$/, "");
    const candidates = [
      ...[`${name}.ts`, `${name}.mjs`, `${name}.py`, name, `${name}-blood`].map((f) => path.join(tac, f)),
      ...(applets ? [path.join(tac, applets, "src", `${under}.blood`)] : []),
      ...[...byRepo.values()].map((f) => path.join(projects, f, `blood-${name}`, "src", "main.blood")),
      ...[...byRepo.values()].filter((f) => f.toLowerCase() === name.toLowerCase() || f.toLowerCase() === stem.toLowerCase()).map((f) => path.join(projects, f)),
    ];
    return candidates.find((c) => kind(c)) ?? null;
  };

  const bin = path.join(home, ".local", "bin");
  const commands = new Map<string, string[]>();
  for (const f of list(bin)) {
    if (/\.(old|bak|prev|previous)\b|\.(old|bak|prev|previous)-|\.(ps1|dll|pdb)$/i.test(f)) continue;
    const name = f.replace(/\.(exe|cmd)$/i, "");
    commands.set(name, [...(commands.get(name) ?? []), f]);
  }
  const tools: Tool[] = [];
  const other: string[] = [];
  const used = new Set<string>();
  for (const [name, files] of commands) {
    // A shim script names the source it runs; a binary is matched to a source of the same name.
    let source: string | null = null;
    const script = files.find((f) => !f.includes(".") && statSync(path.join(bin, f)).size < 8192);
    if (script) {
      const target = [...head(path.join(bin, script)).matchAll(/(?:\/Projects|\/\.door\/tac)\/([\w./-]+\.(?:ts|mjs|py))/g)].pop();
      if (target) {
        const rel = target[0].startsWith("/.door/tac") ? path.join(shared, target[1]) : target[1];
        const p = path.join(projects, rel);
        if (kind(p)) source = p;
      }
    }
    source ??= sourceFor(name);
    const found = source ? describePath(source, name) : null;
    // A script with its own header (not a binary of unknown origin) is ours even with no repo behind it.
    const own = !found && script ? describePath(path.join(bin, script), name) : null;
    const applet = script && applets && new RegExp(`${applets}(\\.exe)?"?\\s+[\\w-]+\\s+"\\$@"`).test(head(path.join(bin, script)));
    const hit = found ?? (own?.desc ? own : applet ? { desc: `part of ${applets} (\`${name} --help\` shows its flags)`, text: "" } : null);
    if (!hit) {
      other.push(name);
      continue;
    }
    if (source) used.add(source);
    tools.push({ name, desc: hit.desc, where: source ? short(source) : "~/.local/bin", installed: true, text: hit.text });
  }

  // Tool scripts nothing installs: anything in the shared tools folder, or a repo's tools/, that reads its own arguments.
  const folders = [tac, ...[...byRepo.values()].filter((f) => f !== shared).map((f) => path.join(projects, f, "tools"))];
  for (const dir of folders) {
    for (const f of dir === tac ? tacNames : list(dir)) {
      const p = path.join(dir, f);
      if (used.has(p) || /\.(test|fixture|perf|tear|live\.test)\b|\.d\.m?ts$|^(fixtures|git-hooks|node_modules)$/.test(f)) continue;
      const isDir = kind(p) === "dir";
      if (isDir ? dir !== tac : !/\.(ts|mjs|py|sh)$/.test(f)) continue;
      if (!isDir && !/^#!|import\.meta\.main|process\.argv|__main__|^\s*(\/\/|#).*\bUsage\b/im.test(readFileSync(p, "utf8"))) continue;
      const name = f.replace(/\.(ts|mjs|py|sh)$/, "");
      if (isDir && commands.has(name.replace(/-blood$/, ""))) continue;
      const found = describePath(p, name)!;
      tools.push({ name, desc: found.desc, where: short(p), installed: false, text: found.text });
    }
  }
  return { tools, repos, other };
}

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…");

export function report(filter = "", found = discover()): string {
  const want = filter.toLowerCase();
  const hit = (t: Tool) => `${t.name} ${t.desc} ${t.where} ${t.text}`.toLowerCase().includes(want);
  const line = (t: Tool, width: number) => `${t.name} — ${cut(t.desc || "(no header)", width)}`;
  const out: string[] = [];
  if (want) {
    const tools = found.tools.filter(hit);
    for (const t of tools) out.push(`${line(t, 140)}  [${t.installed ? "command" : "script"}: ${t.where}]`);
    for (const t of found.repos.filter(hit)) out.push(`${line(t, 140)}  [repo: ${t.where}]`);
    const bare = found.other.filter((n) => n.toLowerCase().includes(want));
    if (bare.length) out.push(`on PATH, no source found: ${bare.join(", ")}`);
    return out.length ? out.join("\n") : `Nothing on this PC matches "${filter}" (commands, tool scripts, our repos). Try a shorter word.`;
  }
  out.push("## Commands (~/.local/bin)", ...found.tools.filter((t) => t.installed).map((t) => line(t, 70)));
  out.push("## Our repos (~/Projects)", ...found.repos.map((t) => line(t, 70)));
  const scripts = found.tools.filter((t) => !t.installed);
  out.push(`## Tool scripts with no command (\`hq tools <word>\` describes them)`);
  const groups = new Map<string, string[]>();
  for (const t of scripts) {
    const dir = t.where.slice(0, t.where.lastIndexOf("/"));
    groups.set(dir, [...(groups.get(dir) ?? []), t.name]);
  }
  // A port's one-off scripts run to hundreds: count those, the word search still finds each one.
  for (const [dir, names] of groups) out.push(`${dir}/: ${names.length > 20 && dir !== "tac" ? `${names.length} scripts` : names.join(", ")}`);
  out.push(`## Also on PATH, no source of ours found`, found.other.join(", "));
  return out.join("\n");
}

const KEPT = path.join(os.homedir(), ".cache", "hq", "tools.json");
type Found = ReturnType<typeof discover>;

function lookNow(): Found {
  const found = discover();
  writeFileSync(`${KEPT}.new`, JSON.stringify(found));
  renameSync(`${KEPT}.new`, KEPT);
  return found;
}

function kept(): Found | null {
  try {
    return JSON.parse(readFileSync(KEPT, "utf8"));
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--refresh") lookNow();
  else {
    const word = args.join(" ");
    const said = report(word, kept() ?? lookNow());
    console.log(said.startsWith("Nothing on this PC") ? report(word, lookNow()) : said);
  }
}
