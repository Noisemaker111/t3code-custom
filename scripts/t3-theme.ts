#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/namespace-node-imports, t3code/no-global-process-runtime -- a command line tool for theme files, not an Effect program.
// Command: `node scripts/t3-theme.ts <new|use|list|validate|preview|export|--help>` — make, switch, preview and keep T3 Code themes

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import {
  captureRealT3Previews,
  loadGitThemeSnapshot,
  STOCK_THEME,
  type PreviewTarget,
  type PreviewTheme,
} from "./t3-theme-preview.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const REPO_THEMES_DIR = join(REPO_ROOT, "themes");
const LIVE_THEMES_DIR = join(homedir(), ".t3", "userdata", "themes");
const DEFAULT_PREVIEW_DIR = join(REPO_ROOT, ".preview");
// Jon's PC runs no T3 of its own: its window shows dev-box's.
const DEFAULT_HOST = process.platform === "win32" ? "t3" : undefined;
const THEME_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MAX_CSS_CHARS = 100_000;
const MAX_BG_BYTES = 16 * 1024 * 1024;
const BG_EXTS = [".png", ".jpg", ".jpeg", ".webp"] as const;

export const COLOR_ROLES = new Set([
  "canvas",
  "chrome",
  "toolbar",
  "toolbarForeground",
  "toolbarBorder",
  "toolbarControl",
  "toolbarControlForeground",
  "toolbarControlHover",
  "surface",
  "surfaceRaised",
  "surfaceOverlay",
  "text",
  "textMuted",
  "border",
  "input",
  "focus",
  "accent",
  "accentForeground",
  "secondary",
  "secondaryForeground",
  "muted",
  "mutedForeground",
  "placeholder",
  "secondaryLabel",
  "iconMuted",
  "error",
  "errorForeground",
  "errorSurface",
  "warning",
  "warningForeground",
  "warningSurface",
  "update",
  "updateForeground",
  "updateSurface",
  "accentSurface",
  "accentSurfaceForeground",
  "messageSurface",
  "messageForeground",
  "messageAction",
  "messageActionForeground",
  "messageActionHover",
  "codeBackground",
  "codeForeground",
  "searchMatchBackground",
  "searchMatchForeground",
  "searchMatchActiveBackground",
  "searchMatchActiveForeground",
  "sidebar",
  "sidebarForeground",
  "sidebarMutedForeground",
  "sidebarControlSurface",
  "sidebarRowHover",
  "sidebarRowActive",
  "sidebarRowSelected",
  "sidebarBorder",
  "terminalBackground",
  "terminalForeground",
  "terminalCursor",
  "terminalSelection",
  "terminalScrollbar",
  "terminalScrollbarHover",
]);

type ThemePayload = {
  version?: number;
  name?: unknown;
  appearance?: unknown;
  canvas?: unknown;
  accent?: unknown;
  colors?: Record<string, unknown>;
  variants?: {
    light?: Record<string, unknown>;
    dark?: Record<string, unknown>;
  };
  css?: unknown;
};

export function findBgFile(dir: string, themeId: string): string | null {
  for (const ext of BG_EXTS) {
    const candidate = join(dir, `${themeId}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function validateColorMap(label: string, map: unknown, errors: string[]): void {
  if (map === undefined) return;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    errors.push(`${label} must be an object`);
    return;
  }
  for (const [role, value] of Object.entries(map as Record<string, unknown>)) {
    if (!COLOR_ROLES.has(role)) {
      errors.push(`${label}: unknown color role "${role}"`);
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      errors.push(`${label}.${role}: color value must be a non-empty string`);
    }
  }
}

export function validateThemeFile(filePath: string): string[] {
  const errors: string[] = [];
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    return [`cannot read ${filePath}: ${String(err)}`];
  }

  let parsed: ThemePayload;
  try {
    parsed = JSON.parse(raw) as ThemePayload;
  } catch (err) {
    return [`invalid JSON in ${filePath}: ${String(err)}`];
  }

  const cssPath = filePath.replace(/\.json$/, ".css");
  if (existsSync(cssPath)) parsed.css = readFileSync(cssPath, "utf8");

  if (typeof parsed.name !== "string" || parsed.name.trim().length === 0) {
    errors.push("missing required string field `name`");
  }
  if (parsed.appearance !== "light" && parsed.appearance !== "dark") {
    errors.push('`appearance` must be "light" or "dark"');
  }
  if (
    parsed.canvas !== undefined &&
    (typeof parsed.canvas !== "string" || !/^#[0-9a-f]{3,8}$/i.test(parsed.canvas))
  ) {
    errors.push("`canvas` must be a hex color when set");
  }
  if (
    parsed.accent !== undefined &&
    (typeof parsed.accent !== "string" || !/^#[0-9a-f]{3,8}$/i.test(parsed.accent))
  ) {
    errors.push("`accent` must be a hex color when set");
  }

  validateColorMap("colors", parsed.colors, errors);
  if (parsed.variants !== undefined) {
    if (!parsed.variants || typeof parsed.variants !== "object" || Array.isArray(parsed.variants)) {
      errors.push("`variants` must be an object");
    } else {
      for (const key of Object.keys(parsed.variants)) {
        if (key !== "light" && key !== "dark") {
          errors.push(`variants: unsupported key "${key}" (use "light" or "dark")`);
        }
      }
      validateColorMap("variants.light", parsed.variants.light, errors);
      validateColorMap("variants.dark", parsed.variants.dark, errors);
    }
  }

  if (parsed.css !== undefined) {
    if (typeof parsed.css !== "string") {
      errors.push("`css` must be a string");
    } else {
      if (parsed.css.length > MAX_CSS_CHARS) {
        errors.push(`css length ${parsed.css.length} exceeds ${MAX_CSS_CHARS} character limit`);
      }
      if (/@import\b/i.test(parsed.css)) {
        errors.push("css cannot contain @import (stripped by T3 Code)");
      }
      if (/image-set\(|\bsrc\(/i.test(parsed.css)) {
        errors.push("css cannot contain image-set() or src() (stripped by T3 Code)");
      }
      if (/url\((?![ \t\n\f\r]*["']?(?:data:|#))/i.test(parsed.css)) {
        const hasEncodedHash = /url\(%23/i.test(parsed.css);
        errors.push(
          hasEncodedHash
            ? "css url() only allows data: or #id (avoid SVG fill='url(%23...)' inside data URIs; use flat/layered SVG fills instead)"
            : "css url() only allows data: or #id; use var(--theme-background-image) for background files",
        );
      }
    }
  }

  const themeId = basename(filePath, extname(filePath));
  const bg = findBgFile(resolve(filePath, ".."), themeId);
  if (bg) {
    const size = statSync(bg).size;
    if (size > MAX_BG_BYTES) {
      errors.push(`background image ${basename(bg)} is ${(size / 1e6).toFixed(2)} MB (max 16 MB)`);
    }
  }

  return errors;
}

function listDirThemes(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
}

export function resolveThemeSpec(
  spec: string,
  fallbackThemeId?: string,
): { themeId: string; theme: PreviewTheme; backgroundPath: string | null } {
  if (spec === "stock" || spec === "t3-code") {
    return { themeId: "t3-code", theme: STOCK_THEME, backgroundPath: null };
  }

  if (spec.startsWith("git:")) {
    const refSpec = spec.slice(4);
    const [ref = "HEAD", explicitRel] = refSpec.split(":", 2);
    const targetId = explicitRel ? basename(explicitRel, ".json") : fallbackThemeId;
    if (!targetId) throw new Error(`Name the theme file: git:${ref}:themes/<id>.json`);
    return {
      ...loadGitThemeSnapshot(REPO_ROOT, ref, targetId),
      themeId: `${targetId}@${ref.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    };
  }

  const candidates = [
    resolve(spec),
    join(REPO_THEMES_DIR, `${spec}.json`),
    join(LIVE_THEMES_DIR, `${spec}.json`),
  ];

  for (const filePath of candidates) {
    if (existsSync(filePath) && filePath.endsWith(".json")) {
      const theme = JSON.parse(readFileSync(filePath, "utf8")) as PreviewTheme;
      const themeId = basename(filePath, ".json");
      const dir = resolve(filePath, "..");
      const siblingCss = join(dir, `${themeId}.css`);
      if (existsSync(siblingCss) && !theme.css) {
        theme.css = readFileSync(siblingCss, "utf8");
      }
      const bg = findBgFile(dir, themeId);
      return { themeId, theme, backgroundPath: bg };
    }
  }

  throw new Error(
    `Theme not found: "${spec}" (tried path, themes/${spec}.json, and live themes dir)`,
  );
}

/** The one file a server publishes: the colors in `<id>.json` with `<id>.css` inside it. */
export function assembleTheme(dir: string, themeId: string): string {
  const theme = JSON.parse(readFileSync(join(dir, `${themeId}.json`), "utf8")) as ThemePayload;
  const cssPath = join(dir, `${themeId}.css`);
  if (existsSync(cssPath)) theme.css = readFileSync(cssPath, "utf8");
  return `${JSON.stringify(theme, null, 2)}\n`;
}

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

/** Publishes every repo theme on `host` (this machine when unset), then selects `themeId`. */
function useTheme(themeId: string, host: string | undefined): void {
  const ids = listDirThemes(REPO_THEMES_DIR).map((file) => basename(file, ".json"));
  if (!ids.includes(themeId)) {
    throw new Error(`No theme "${themeId}" in themes/. Have: ${ids.join(", ")}`);
  }
  const staging = mkdtempSync(join(tmpdir(), "t3-themes-"));
  try {
    const files: string[] = [];
    for (const id of ids) {
      const errors = validateThemeFile(join(REPO_THEMES_DIR, `${id}.json`));
      if (errors.length > 0) throw new Error(`${id}: ${errors.join("; ")}`);
      const background = findBgFile(REPO_THEMES_DIR, id);
      if (background) {
        copyFileSync(background, join(staging, basename(background)));
        files.push(basename(background));
      }
      writeFileSync(join(staging, `${id}.json`), assembleTheme(REPO_THEMES_DIR, id), "utf8");
      // Last, so the server never reads a theme before its background is there.
      files.push(`${id}.json`);
    }
    if (host) {
      const dir = ".t3/userdata/themes";
      run("ssh", [host, `mkdir -p ${dir}/.incoming`]);
      run("scp", ["-q", ...files.map((file) => join(staging, file)), `${host}:${dir}/.incoming/`]);
      const moves = files.map((file) => `mv ${dir}/.incoming/${file} ${dir}/${file}`);
      run("ssh", [host, [...moves, `~/.local/bin/t3 theme set ${themeId}`].join(" && ")]);
    } else {
      mkdirSync(LIVE_THEMES_DIR, { recursive: true });
      for (const file of files) {
        const incoming = join(LIVE_THEMES_DIR, `.${file}.incoming`);
        copyFileSync(join(staging, file), incoming);
        renameSync(incoming, join(LIVE_THEMES_DIR, file));
      }
      run("t3", ["theme", "set", themeId]);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function newTheme(themeId: string, from: string, name: string): void {
  if (!THEME_ID.test(themeId)) throw new Error("A theme id is lowercase words joined by hyphens.");
  if (
    findBgFile(REPO_THEMES_DIR, themeId) ||
    existsSync(join(REPO_THEMES_DIR, `${themeId}.json`))
  ) {
    throw new Error(`Theme "${themeId}" already exists.`);
  }
  const source = join(REPO_THEMES_DIR, `${from}.json`);
  if (!existsSync(source)) throw new Error(`No theme "${from}" in themes/ to start from.`);
  const theme = JSON.parse(readFileSync(source, "utf8")) as ThemePayload;
  theme.name = name;
  writeFileSync(
    join(REPO_THEMES_DIR, `${themeId}.json`),
    `${JSON.stringify(theme, null, 2)}\n`,
    "utf8",
  );
  const css = join(REPO_THEMES_DIR, `${from}.css`);
  if (existsSync(css)) copyFileSync(css, join(REPO_THEMES_DIR, `${themeId}.css`));
  const background = findBgFile(REPO_THEMES_DIR, from);
  if (background) {
    copyFileSync(background, join(REPO_THEMES_DIR, `${themeId}${extname(background)}`));
  }
}

function cmdHelp(): void {
  console.log(`T3 Code theme preset CLI

Commands:
  node scripts/t3-theme.ts new <id> --from <id> [--name <name>]
                                                   Copy a theme in themes/ as the start of a new one
  node scripts/t3-theme.ts use <id> [--host <ssh>|--local]
                                                   Publish every theme in themes/ and switch to one
  node scripts/t3-theme.ts list                      List repo themes and this machine's live ones
  node scripts/t3-theme.ts validate [path]           Validate one theme or all in themes/
  node scripts/t3-theme.ts preview <id|stock> [opts] Render a hidden headless T3 showcase chat PNG
      --dark | --light | --both                    Appearance mode (default: theme's appearance)
      --wide                                       Hide right details panel (full-width chat)
      --terminal                                   Include bottom terminal drawer in showcase
      --subagents                                  Seed an active 5-robot subagent wave + capture hover & right-panel states
      --picker                                     Capture New Chat projects before and after a mobile swipe
      --usage <url> [--usage-label <text>]         Capture Usage > Limits before and after adding this HTTP usage source
      --asks                                       Seed 6 open asks above the showcase composer + capture hover-expanded state
      --before <stock|id|git:HEAD~1|path>          Also capture a matching before PNG on the same chat
      --out <fileOrDir>                            Output PNG path or folder (default: .preview/)
      --width <px>  --height <px>                  Viewport size (default: 1440x920)
      --html                                       Keep generated self-contained HTML beside PNG
      --open                                       Open interactive showcase HTML in default browser
  node scripts/t3-theme.ts export <themeId> [--host <ssh>|--local]
                                                   Keep a theme edited in the app: pull it into themes/`);
}

function parseHost(args: string[]): string | undefined {
  if (args.includes("--local")) return undefined;
  return parseFlagValue(args, "--host") ?? DEFAULT_HOST;
}

function cmdList(): void {
  const repoFiles = listDirThemes(REPO_THEMES_DIR);
  const liveFiles = listDirThemes(LIVE_THEMES_DIR);
  console.log(`Repo presets (${REPO_THEMES_DIR}):`);
  if (repoFiles.length === 0) console.log("  (none yet)");
  for (const f of repoFiles) {
    const id = basename(f, ".json");
    const bg = findBgFile(REPO_THEMES_DIR, id);
    const hasCss = existsSync(join(REPO_THEMES_DIR, `${id}.css`));
    console.log(`  - ${id}${hasCss ? " (+ .css)" : ""}${bg ? ` (+ ${basename(bg)})` : ""}`);
  }
  console.log(`Live published (${LIVE_THEMES_DIR}):`);
  if (liveFiles.length === 0) console.log("  (none yet)");
  for (const f of liveFiles) {
    const id = basename(f, ".json");
    const bg = findBgFile(LIVE_THEMES_DIR, id);
    console.log(`  - ${id}${bg ? ` (+ ${basename(bg)})` : ""}`);
  }
}

function cmdValidate(target?: string): number {
  const files = target
    ? [resolve(target)]
    : listDirThemes(REPO_THEMES_DIR).map((f) => join(REPO_THEMES_DIR, f));

  if (files.length === 0) {
    console.log("validate: 0 theme files in themes/ (OK)");
    return 0;
  }

  let failed = 0;
  for (const file of files) {
    const errors = validateThemeFile(file);
    if (errors.length === 0) {
      console.log(`OK   ${file}`);
    } else {
      failed++;
      console.error(`FAIL ${file}`);
      for (const e of errors) console.error(`  - ${e}`);
    }
  }
  return failed > 0 ? 1 : 0;
}

function cmdNew(args: string[]): number {
  const [themeId] = args;
  const from = parseFlagValue(args, "--from");
  if (!themeId || themeId.startsWith("--") || !from) {
    console.error("Usage: node scripts/t3-theme.ts new <id> --from <id> [--name <name>]");
    return 1;
  }
  newTheme(themeId, from, parseFlagValue(args, "--name") ?? themeId);
  console.log(`Made themes/${themeId}.*; edit it, then: node scripts/t3-theme.ts use ${themeId}`);
  return 0;
}

function cmdUse(args: string[]): number {
  const [themeId] = args;
  if (!themeId || themeId.startsWith("--")) {
    console.error("Usage: node scripts/t3-theme.ts use <id> [--host <ssh>|--local]");
    return 1;
  }
  useTheme(themeId, parseHost(args));
  return 0;
}

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function openInBrowser(htmlPath: string): void {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", htmlPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [htmlPath], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else {
    spawn("xdg-open", [htmlPath], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  }
}

async function cmdPreview(args: string[]): Promise<number> {
  const flagsWithValue = new Set([
    "--before",
    "--out",
    "--width",
    "--height",
    "--t3-dir",
    "--usage",
    "--usage-label",
  ]);
  let spec: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (flagsWithValue.has(tok)) {
      i++;
      continue;
    }
    if (!tok.startsWith("--")) {
      spec = tok;
      break;
    }
  }
  if (!spec) {
    console.error(
      "Usage: node scripts/t3-theme.ts preview <themeId|stock|path> [--dark|--light|--both] [--before <stock|id|git:HEAD~1>] [--out <path>] [--width N] [--height N] [--t3-dir <path>] [--open]",
    );
    return 1;
  }

  const resolved = resolveThemeSpec(spec);
  const terminal = args.includes("--terminal");
  const subagents = args.includes("--subagents");
  const asks = args.includes("--asks");
  const shouldOpen = args.includes("--open");
  const beforeSpec = parseFlagValue(args, "--before");
  const outArg = parseFlagValue(args, "--out");
  const t3CustomDir = parseFlagValue(args, "--t3-dir");
  const width = Number(parseFlagValue(args, "--width") ?? "1440");
  const height = Number(parseFlagValue(args, "--height") ?? "920");

  const modes: Array<"dark" | "light"> = args.includes("--both")
    ? ["dark", "light"]
    : args.includes("--light")
      ? ["light"]
      : args.includes("--dark")
        ? ["dark"]
        : [resolved.theme.appearance === "light" ? "light" : "dark"];

  const outIsFile = Boolean(outArg && outArg.toLowerCase().endsWith(".png"));
  const outDir = outArg
    ? outIsFile
      ? resolve(outArg, "..")
      : resolve(outArg)
    : DEFAULT_PREVIEW_DIR;
  mkdirSync(outDir, { recursive: true });

  const suffix = terminal ? "-term" : "";
  const targets: PreviewTarget[] = [];
  for (const mode of modes) {
    if (beforeSpec) {
      const beforeTarget = resolveThemeSpec(beforeSpec, resolved.themeId);
      targets.push({
        themeId: beforeTarget.themeId,
        theme: beforeTarget.theme,
        backgroundPath: beforeTarget.backgroundPath,
        mode,
        pngPath: join(outDir, `${resolved.themeId}-before-${mode}${suffix}.png`),
      });
    }
    const explicit = outIsFile && modes.length === 1 && !beforeSpec ? resolve(outArg!) : undefined;
    targets.push({
      themeId: resolved.themeId,
      theme: resolved.theme,
      backgroundPath: resolved.backgroundPath,
      mode,
      pngPath:
        explicit ??
        join(
          outDir,
          `${beforeSpec ? `${resolved.themeId}-after` : resolved.themeId}-${mode}${suffix}.png`,
        ),
    });
  }

  const usageUrl = parseFlagValue(args, "--usage");
  const usageSource = usageUrl
    ? { url: usageUrl, label: parseFlagValue(args, "--usage-label") ?? "Usage source" }
    : undefined;
  const saved = await captureRealT3Previews({
    ...(t3CustomDir ? { t3CustomDir } : {}),
    width,
    height,
    terminal,
    subagents,
    asks,
    picker: args.includes("--picker"),
    ...(usageSource ? { usageSource } : {}),
    targets,
  });
  for (let i = 0; i < saved.length; i++) {
    const label = beforeSpec && i % 2 === 0 ? "BEFORE " : "PREVIEW";
    console.log(`${label} ${saved[i]}`);
  }
  if (shouldOpen && saved[0]) openInBrowser(saved[0]);
  return 0;
}

function cmdExport(args: string[]): number {
  const [themeId] = args;
  if (!themeId || !THEME_ID.test(themeId)) {
    console.error("Usage: node scripts/t3-theme.ts export <themeId> [--host <ssh>|--local]");
    return 1;
  }
  const host = parseHost(args);
  const staging = mkdtempSync(join(tmpdir(), "t3-themes-"));
  try {
    if (host) {
      run("scp", ["-q", `${host}:.t3/userdata/themes/${themeId}.*`, staging]);
    }
    const sourceDir = host ? staging : LIVE_THEMES_DIR;
    const source = join(sourceDir, `${themeId}.json`);
    if (!existsSync(source)) throw new Error(`Not found in live themes: ${themeId}`);
    const theme = JSON.parse(readFileSync(source, "utf8")) as ThemePayload;
    mkdirSync(REPO_THEMES_DIR, { recursive: true });
    const css = join(REPO_THEMES_DIR, `${themeId}.css`);
    if (typeof theme.css === "string" && theme.css.trim().length > 0) {
      writeFileSync(css, theme.css, "utf8");
    } else {
      rmSync(css, { force: true });
    }
    delete theme.css;
    const destination = join(REPO_THEMES_DIR, `${themeId}.json`);
    writeFileSync(destination, `${JSON.stringify(theme, null, 2)}\n`, "utf8");
    const background = findBgFile(sourceDir, themeId);
    if (background) copyFileSync(background, join(REPO_THEMES_DIR, basename(background)));
    console.log(`Exported themes/${themeId}.*`);
    return cmdValidate(destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  let code = 0;
  try {
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") cmdHelp();
    else if (cmd === "list") cmdList();
    else if (cmd === "validate") code = cmdValidate(rest[0]);
    else if (cmd === "new") code = cmdNew(rest);
    else if (cmd === "use") code = cmdUse(rest);
    else if (cmd === "preview") code = await cmdPreview(rest);
    else if (cmd === "export") code = cmdExport(rest);
    else {
      console.error(`Unknown command: ${cmd}\n`);
      cmdHelp();
      code = 1;
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    code = 1;
  }
  process.exit(code);
}
