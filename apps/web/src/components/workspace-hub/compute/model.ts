// Names, guard caps and what is wrong with the machines.
import { count, ms, stampOf } from "../telemetry/format";
import type { Tone } from "../telemetry/model";
import type { Flag } from "../wall/parts";
import type { ComputeSection, GuardLimits, Job, Place } from "./types";

export const isOwned = (p: Place) => p.kind === "pc" || p.kind === "vps" || p.kind === "fleet";

export function hostName(raw: string | null | undefined): string {
  const s = (raw ?? "").toLowerCase();
  if (s.includes("68e543") || s.includes("contabo")) return "Contabo";
  if (s.includes("fc7e4c") || s.includes("dev-box") || s === "vps") return "dev-box";
  if (s.includes("colab")) return "Colab";
  if (s.includes("boat")) return "Boat";
  if (s.includes("gcp")) return "GCP";
  if (s.includes("pc-sandbox")) return "Jon's PC (Sandbox)";
  if (s.includes("pc")) return "Jon's PC";
  return raw || "pool";
}

export const hostOf = (job: Job) =>
  hostName(job.placeLabel || job.place || job.nodeLabel || job.nodeId);
export const placeName = (p: Place) => hostName(p.id);

export function projectOf(job: Job): string {
  const repo = (job.repo ?? "").trim();
  return repo && repo !== "pool" ? (repo.split("/").at(-1) ?? repo) : "pool";
}

/** Work sent to the pool, as opposed to the sandboxes and servers that just live there. */
export const isPoolJob = (job: Job) =>
  job.source === "lease" ||
  (job.repo !== "pc-sandbox" && job.repo !== "t3-sandbox" && job.category !== "server");

/** The hub's three guarded hosts, by place. */
export function guardKey(p: Place): "pc" | "contabo" | "vps" | null {
  if (p.kind === "pc") return "pc";
  if (p.id.includes("68e543") || p.label.toLowerCase().includes("contabo")) return "contabo";
  return p.kind === "vps" ? "vps" : null;
}

export const guardOf = (data: ComputeSection, p: Place): GuardLimits | undefined => {
  const key = guardKey(p);
  return key ? data.guard?.hosts[key] : undefined;
};

export const ramRatio = (p: Place) =>
  p.ramTotalGb > 0 ? Math.min(1, p.ramInUseGb / p.ramTotalGb) : null;

export const gb = (v: number | null | undefined) =>
  v === null || v === undefined || !Number.isFinite(v)
    ? "–"
    : `${Math.round(v * (v >= 100 ? 1 : 10)) / (v >= 100 ? 1 : 10)} GB`;

export const orderName = (id: string) => {
  const name = hostName(id);
  return name === "Jon's PC" ? "PC" : name;
};

export function placeTone(data: ComputeSection, p: Place): Tone {
  if (!p.online) return "err";
  const guard = guardOf(data, p);
  const ram = ramRatio(p);
  if (guard && (p.cpuPct > guard.cpuCapPct || (ram !== null && ram * 100 > guard.ramCapPct)))
    return "warn";
  if ((p.diskFreeGb ?? Infinity) < 40 || p.missingToolchains?.length) return "warn";
  return "ok";
}

export function flags(data: ComputeSection, select: (id: string) => void): Flag[] {
  const out: Flag[] = [];
  if (data.error) out.push({ tone: "err", who: "Compute hub", text: data.error });
  if (!data.error && !data.live)
    out.push({ tone: "err", who: "Compute hub", text: "no live snapshot from the pool" });
  for (const p of data.places) {
    const who = placeName(p);
    const onSelect = () => select(p.id);
    if (!p.online) {
      out.push({ tone: "err", who, text: p.statusDetail || "offline", onSelect });
      continue;
    }
    const guard = guardOf(data, p);
    const ram = ramRatio(p);
    const over: string[] = [];
    if (guard && p.cpuPct > guard.cpuCapPct)
      over.push(`processor ${p.cpuPct}%, cap ${guard.cpuCapPct}%`);
    if (guard && ram !== null && ram * 100 > guard.ramCapPct)
      over.push(`memory ${Math.round(ram * 100)}%, cap ${guard.ramCapPct}%`);
    if ((p.diskFreeGb ?? Infinity) < 40) over.push(`${gb(p.diskFreeGb)} disk left`);
    if (p.missingToolchains?.length) over.push(`missing ${p.missingToolchains.join(", ")}`);
    if (over.length) out.push({ tone: "warn", who, text: over.join(" · "), onSelect });
  }
  const failedQueue = data.queue.jobs.filter((j) => j.status === "failed");
  if (failedQueue.length)
    out.push({
      tone: "warn",
      who: "Queue",
      text: `${failedQueue.length} failed job${failedQueue.length === 1 ? "" : "s"}, latest ${failedQueue
        .map((j) => Date.parse(j.finishedAt ?? j.createdAt ?? ""))
        .filter(Number.isFinite)
        .toSorted((a, b) => b - a)
        .slice(0, 1)
        .map((at) => stampOf(at))
        .join("")}`,
    });
  const exits = data.events.filter((e) => e.phase === "exit");
  const bad = exits.filter((e) => e.exitCode !== null && e.exitCode !== 0);
  if (bad.length)
    out.push({
      tone: "warn",
      who: "Recent runs",
      text: `${bad.length} of the last ${exits.length} failed`,
    });
  for (const e of data.expiring)
    if (e.underUsed)
      out.push({
        tone: "warn",
        who: e.label,
        text: `${count(e.remaining)} ${e.unit} will lapse unused in ${e.daysLeft ?? "–"} days`,
      });
  return out;
}

export const elapsed = (job: Job, now: number) =>
  job.startedAt ? ms(Math.max(0, now - Date.parse(job.startedAt))) : "–";
