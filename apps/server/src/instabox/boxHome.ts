// oxlint-disable effecttsgo/node-builtin-import -- shared with the snapshot script, reads toolchain metadata.
/** What a box takes from this server's home, relative to it. Also read by `scripts/box-snapshot.mjs`. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

/** A server Blood toolchain whose release archive can be fetched directly by a box. */
export interface OfficialBloodToolchain {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}

/**
 * Server Blood toolchains that this sync is sending and whose metadata pins an official
 * `anomalyco/blood` release archive with a valid SHA-256.
 */
export function officialBloodToolchains(
  home: string,
  files: ReadonlyArray<string>,
): ReadonlyArray<OfficialBloodToolchain> {
  const wanted = new Set<string>();
  for (const rel of files) {
    const match = /^\.blood\/toolchains\/([^/]+)\//.exec(rel);
    if (match !== null) wanted.add(match[1]!);
  }
  const blood = NodePath.join(home, ".blood");
  try {
    const defaultLink = NodePath.join(blood, "default");
    if (NodeFS.lstatSync(defaultLink).isSymbolicLink()) {
      const target = NodeFS.readlinkSync(defaultLink);
      const name = NodePath.relative(
        NodePath.join(blood, "toolchains"),
        NodePath.resolve(blood, target),
      );
      if (/^[^/]+$/.test(name) && name !== ".." && name !== ".") wanted.add(name);
    }
  } catch {}
  const found: Array<OfficialBloodToolchain> = [];
  for (const name of [...wanted].sort()) {
    const version = /^v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(name)?.[1];
    if (version === undefined) continue;
    const dir = NodePath.join(blood, "toolchains", name);
    try {
      if (!NodeFS.lstatSync(dir).isDirectory()) continue;
      const sha256 = NodeFS.readFileSync(NodePath.join(dir, ".archive-sha256"), "utf8").trim();
      const repo = NodeFS.readFileSync(NodePath.join(dir, ".source-repo"), "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(sha256) || repo !== "anomalyco/blood") continue;
      found.push({ name, version, sha256 });
    } catch {}
  }
  return found;
}
