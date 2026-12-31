/** What a box takes from this server's home, relative to it. Also read by `scripts/box-snapshot.mjs`. */

/** Settings, which the image has too. Logins are not in it: an image outlives every box. */
export const SETTINGS = [
  ".claude/settings.json",
  ".claude/CLAUDE.md",
  ".claude/hooks",
  ".claude/skills",
  ".claude/output-styles",
  ".claude/plugins",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".codex/model-catalog.json",
  ".codex/skills",
  ".config/opencode",
  ".cache/opencode/models.json",
  ".gemini/GEMINI.md",
  ".gemini/config",
  ".agents/skills",
  ".gitconfig",
];
/** Inside those, but only for this server: the password of its own OpenCode service. */
export const SERVER_ONLY = [".config/opencode/service.json"];

/**
 * Program transfers preserve hardlinked shims and skip nested compiler caches such as
 * `.local/bin/compute-pool/.blood`. The anchored pattern leaves the root `.blood` toolchains alone.
 */
export const PROGRAM_RSYNC_FLAGS = ["--hard-links", "--exclude=/**/.blood/"] as const;

/**
 * Blood's launcher, default toolchain and profiler libraries, plus every installed toolchain.
 * The launcher can fall back to a matching toolchain beside the default binary, so these travel together.
 */
export const BLOOD_PROGRAMS = [".blood/bin", ".blood/default", ".blood/prof", ".blood/toolchains"];
