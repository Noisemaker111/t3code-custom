// settings: what this machine says about itself, from `~/.config/hq/config.json` (`HQ_CONFIG` names another). The
// program holds nobody's paths, hosts or repo names: they come from here (the keys are in hq/README.md).
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type DevloopRepo = { repo: string; github?: string; workflow?: string };
export type Settings = {
  root?: string;
  program?: string;
  hosts?: string;
  toolsRepo?: string;
  applets?: string;
  install?: string[];
  devloop?: {
    owner: string;
    repos: DevloopRepo[];
    trunks: string[];
    wholePieces: string[];
    promptPolicy: string;
    machines: { id: string; name: string; until?: string }[];
  };
};

export function settings(): Settings {
  const file = process.env.HQ_CONFIG || path.join(os.homedir(), ".config", "hq", "config.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Settings) : {};
}

/** A leading `~/` means this machine's home. */
export const expandHome = (p: string) => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/** The HQ folder T3 knows as the HQ project: the ledger and scorers.json are there. */
export const hqRoot = () => process.env.HQ_ROOT || expandHome(settings().root ?? "~/Projects/hq");

export const hqBin = () => path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "hq.exe" : "hq");
