#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/namespace-node-imports, t3code/no-global-process-runtime -- a command line tool for theme files, not an Effect program.
// Command: `node scripts/t3-theme.ts <list|validate|sync|preview|export|check|--help>` — list, validate, preview, export, sync and check T3 Code theme presets

import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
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
    const targetId = explicitRel
      ? basename(explicitRel, ".json")
      : (fallbackThemeId ?? "holiday-hearth");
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

export function syncThemeCss(
  themeId: string,
  opts: { themesDir?: string; liveThemesDir?: string; stage?: boolean } = {},
): { jsonPath: string; cssChars: number; stagedBg: string | null; errors: string[] } {
  const themesDir = opts.themesDir ?? REPO_THEMES_DIR;
  const liveDir = opts.liveThemesDir ?? LIVE_THEMES_DIR;
  const jsonPath = join(themesDir, `${themeId}.json`);
  const cssPath = join(themesDir, `${themeId}.css`);

  if (!existsSync(jsonPath)) {
    throw new Error(`Theme JSON not found: ${jsonPath}`);
  }
  const theme = JSON.parse(readFileSync(jsonPath, "utf8")) as ThemePayload;
  if (existsSync(cssPath)) {
    theme.css = readFileSync(cssPath, "utf8");
    writeFileSync(jsonPath, JSON.stringify(theme, null, 2) + "\n", "utf8");
  }

  let stagedBg: string | null = null;
  if (opts.stage) {
    const srcBg = findBgFile(themesDir, themeId);
    if (srcBg) {
      mkdirSync(liveDir, { recursive: true });
      const dstBg = join(liveDir, basename(srcBg));
      copyFileSync(srcBg, dstBg);
      stagedBg = dstBg;
    }
  }

  const errors = validateThemeFile(jsonPath);
  return {
    jsonPath,
    cssChars: typeof theme.css === "string" ? theme.css.length : 0,
    stagedBg,
    errors,
  };
}

function cmdHelp(): void {
  console.log(`T3 Code theme preset CLI

Commands:
  node scripts/t3-theme.ts list                      List repo presets and live T3 themes
  node scripts/t3-theme.ts validate [path]           Validate one JSON preset or all in themes/
  node scripts/t3-theme.ts sync <themeId> [--stage]  Embed themes/<id>.css into <id>.json & validate
                                                   (--stage also copies bg image to live T3 themes dir)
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
  node scripts/t3-theme.ts export <themeId>          Pull live theme JSON, CSS, and bg image into themes/
  node scripts/t3-theme.ts check                     Validate all repo presets and live themes`);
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

function cmdSync(args: string[]): number {
  const stage = args.includes("--stage");
  const themeId = args.find((a) => !a.startsWith("--"));
  if (!themeId) {
    console.error("Usage: node scripts/t3-theme.ts sync <themeId> [--stage]");
    return 1;
  }
  const cleanId = basename(themeId, extname(themeId));
  const result = syncThemeCss(cleanId, { stage });
  if (result.errors.length > 0) {
    console.error(`FAIL ${result.jsonPath}`);
    for (const e of result.errors) console.error(`  - ${e}`);
    return 1;
  }
  console.log(`SYNC OK ${result.jsonPath} (css: ${result.cssChars} chars)`);
  if (result.stagedBg) {
    console.log(`STAGED  ${result.stagedBg}`);
  }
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

function cmdExport(themeId?: string): number {
  if (!themeId) {
    console.error("Usage: node scripts/t3-theme.ts export <themeId>");
    return 1;
  }
  const srcJson = join(LIVE_THEMES_DIR, `${themeId}.json`);
  if (!existsSync(srcJson)) {
    console.error(`Not found in live themes: ${srcJson}`);
    return 1;
  }
  mkdirSync(REPO_THEMES_DIR, { recursive: true });
  const dstJson = join(REPO_THEMES_DIR, `${themeId}.json`);
  copyFileSync(srcJson, dstJson);
  console.log(`Exported ${dstJson}`);

  const parsed = JSON.parse(readFileSync(dstJson, "utf8")) as ThemePayload;
  if (typeof parsed.css === "string" && parsed.css.trim().length > 0) {
    const dstCss = join(REPO_THEMES_DIR, `${themeId}.css`);
    writeFileSync(dstCss, parsed.css, "utf8");
    console.log(`Exported ${dstCss}`);
  }

  const srcBg = findBgFile(LIVE_THEMES_DIR, themeId);
  if (srcBg) {
    const dstBg = join(REPO_THEMES_DIR, basename(srcBg));
    copyFileSync(srcBg, dstBg);
    console.log(`Exported ${dstBg}`);
  }
  return cmdValidate(dstJson);
}

function cmdCheck(): number {
  const validateCode = cmdValidate();
  if (validateCode !== 0) return validateCode;

  const liveFiles = listDirThemes(LIVE_THEMES_DIR).map((f) => join(LIVE_THEMES_DIR, f));
  for (const file of liveFiles) {
    const errors = validateThemeFile(file);
    if (errors.length > 0) {
      console.error(`FAIL live theme ${file}`);
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }
  }
  console.log(
    `check: OK (${listDirThemes(REPO_THEMES_DIR).length} repo presets, ${liveFiles.length} live themes)`,
  );
  return 0;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  let code = 0;
  try {
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") cmdHelp();
    else if (cmd === "list") cmdList();
    else if (cmd === "validate") code = cmdValidate(rest[0]);
    else if (cmd === "sync") code = cmdSync(rest);
    else if (cmd === "preview") code = await cmdPreview(rest);
    else if (cmd === "export") code = cmdExport(rest[0]);
    else if (cmd === "check") code = cmdCheck();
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
