// Everything the wall pages read. A page is one section (the Telemetry page's projects each add one
// while open). What is kept shows at once; the hub answers with nothing, a patch or the section;
// nothing is asked while the page is hidden or closed.
import { useSyncExternalStore } from "react";

import { getHubApiBase, hubRequestInit, type FleetReportResponse } from "../hubApi";
import { applyPatch, type Patch } from "./patch";
import { recall, remember } from "./store";
import type { FleetSeries, ProjectSeries, RumSeries, SiteSeries, WorkerSeries } from "./types";

/** The collectors rewrite about once a minute, so asking sooner only finds nothing. */
export const REFRESH_MS = 60_000;
/** After this many answers of "unchanged" nothing is moving, so asking slows to a fifth. */
const QUIET_AFTER = 3;
export const QUIET_SLOWDOWN = 5;
/** A page that moves every few seconds is saved no more often than this. */
const KEEP_EVERY_MS = 50_000;

export interface Alert {
  from: string;
  text: string;
  count: number;
}

export interface FleetSection {
  report: FleetReportResponse;
  series: FleetSeries;
  alerts: Alert[];
}

export interface ProjectSection {
  report: FleetReportResponse["projects"][number];
  series: ProjectSeries | null;
  workers: WorkerSeries[];
  sites: SiteSeries[];
  rum: RumSeries[];
}

export interface Snapshot {
  value: unknown;
  /** When the hub last confirmed this value; 0 before there is one. */
  checkedAt: number;
  /** The clock when this snapshot was made. */
  now: number;
  failed: boolean;
  /** The hub answered, but does not serve this page: it is older than the app. */
  missing: boolean;
}

interface Entry {
  snapshot: Snapshot;
  rev: string;
  listeners: Set<() => void>;
  askedAt: number;
  unchanged: number;
  pending: boolean;
  recalled: Promise<void>;
  /** How often a watched section is asked for. */
  everyMs: number;
  keptAt: number;
}

const EMPTY: Snapshot = { value: null, checkedAt: 0, now: 0, failed: false, missing: false };
const entries = new Map<string, Entry>();
let timer: ReturnType<typeof setTimeout> | undefined;

const dueAt = (entry: Entry) =>
  entry.askedAt + entry.everyMs * (entry.unchanged >= QUIET_AFTER ? QUIET_SLOWDOWN : 1);

const watched = () => [...entries].filter(([, e]) => e.listeners.size > 0);

function publish(entry: Entry, next: Partial<Snapshot>): void {
  entry.snapshot = { ...entry.snapshot, ...next, now: Date.now() };
  for (const listener of entry.listeners) listener();
}

async function ask(key: string, entry: Entry): Promise<void> {
  if (entry.pending) return;
  entry.pending = true;
  await entry.recalled;
  entry.askedAt = Date.now();
  const have = entry.rev ? `${key.includes("?") ? "&" : "?"}have=${entry.rev}` : "";
  try {
    const response = await fetch(`${getHubApiBase()}${key}${have}`, {
      cache: "no-store",
      ...hubRequestInit(),
    });
    if (response.status === 204) {
      entry.unchanged += 1;
      publish(entry, { checkedAt: Date.now(), failed: false, missing: false });
    } else if (response.ok) {
      const body = (await response.json()) as
        | { rev: string; full: unknown }
        | { rev: string; from: string; patch: Patch };
      if ("patch" in body && body.from !== entry.rev) throw new Error("patch for another revision");
      const value = "full" in body ? body.full : applyPatch(entry.snapshot.value, body.patch);
      entry.rev = body.rev;
      entry.unchanged = 0;
      publish(entry, { value, checkedAt: Date.now(), failed: false, missing: false });
      if (Date.now() - entry.keptAt >= KEEP_EVERY_MS) {
        entry.keptAt = Date.now();
        void remember({
          key,
          rev: body.rev,
          value,
          checkedAt: Date.now(),
          usedAt: Date.now(),
          bytes: JSON.stringify(value).length,
        });
      }
    } else {
      publish(entry, { missing: response.status === 404 });
      throw new Error(`hub ${response.status}`);
    }
  } catch {
    // Start over next time: a half-applied revision must not be patched again.
    entry.rev = "";
    publish(entry, { failed: true });
  } finally {
    entry.pending = false;
    schedule();
  }
}

/** One timer for the whole page, and none while it cannot be seen. */
function schedule(): void {
  clearTimeout(timer);
  timer = undefined;
  const live = watched();
  if (!live.length || document.visibilityState !== "visible") return;
  const next = Math.min(...live.map(([, e]) => (e.pending ? Infinity : dueAt(e))));
  if (!Number.isFinite(next)) return;
  timer = setTimeout(
    () => {
      for (const [key, entry] of watched()) if (dueAt(entry) <= Date.now()) void ask(key, entry);
      schedule();
    },
    Math.max(1000, next - Date.now()),
  );
}

let listening = false;
function onVisibility(): void {
  if (document.visibilityState === "visible") {
    for (const [key, entry] of watched()) if (dueAt(entry) <= Date.now()) void ask(key, entry);
  }
  schedule();
}

function entryFor(key: string, everyMs = REFRESH_MS): Entry {
  let entry = entries.get(key);
  if (entry) return entry;
  const fresh: Entry = {
    snapshot: EMPTY,
    rev: "",
    listeners: new Set(),
    askedAt: 0,
    unchanged: 0,
    pending: false,
    recalled: Promise.resolve(),
    everyMs,
    keptAt: 0,
  };
  fresh.recalled = recall(key).then((kept) => {
    if (!kept) return;
    fresh.rev = kept.rev;
    publish(fresh, { value: kept.value, checkedAt: kept.checkedAt });
    void remember({ ...kept, usedAt: Date.now() });
  });
  entries.set(key, fresh);
  return fresh;
}

/** Keeps a section current for as long as someone watches it. */
export function watchSection(key: string, listener: () => void, everyMs = REFRESH_MS): () => void {
  const entry = entryFor(key, everyMs);
  entry.everyMs = everyMs;
  entry.listeners.add(listener);
  if (!listening) {
    document.addEventListener("visibilitychange", onVisibility);
    listening = true;
  }
  if (document.visibilityState === "visible" && dueAt(entry) <= Date.now()) void ask(key, entry);
  else schedule();
  return () => {
    entry.listeners.delete(listener);
    if (!watched().length) {
      document.removeEventListener("visibilitychange", onVisibility);
      listening = false;
    }
    schedule();
  };
}

/** Ask now, for the refresh button. */
export function refresh(): void {
  for (const [key, entry] of watched()) {
    entry.unchanged = 0;
    void ask(key, entry);
  }
}

const none = () => () => {};
const subscribers = new Map<string, (listener: () => void) => () => void>();
const subscriberFor = (key: string, everyMs: number) => {
  const id = `${everyMs} ${key}`;
  let known = subscribers.get(id);
  if (!known) {
    known = (listener) => watchSection(key, listener, everyMs);
    subscribers.set(id, known);
  }
  return known;
};

export const sectionSnapshot = (key: string): Snapshot => entryFor(key).snapshot;

/** A section by its path on the hub, null for nothing. */
export function useSection(key: string | null, everyMs = REFRESH_MS): Snapshot {
  return useSyncExternalStore(
    key === null ? none : subscriberFor(key, everyMs),
    () => (key === null ? EMPTY : entryFor(key, everyMs).snapshot),
    () => EMPTY,
  );
}

/** The whole fleet, or one project's detail. */
export const telemetryPath = (project: string) =>
  project ? `/api/telemetry/page?${new URLSearchParams({ project })}` : "/api/telemetry/page";

/** The fleet with one project's full detail in place of its summary. */
export function withDetail(fleet: FleetSection, detail: ProjectSection | null): FleetSection {
  if (!detail) return fleet;
  const name = detail.report.project;
  const swap = <T extends { project: string }>(list: T[], value: T | null) =>
    value ? list.map((x) => (x.project === name ? value : x)) : list;
  const others = <T extends { project: string | null }>(list: T[], mine: T[]) => [
    ...list.filter((x) => x.project !== name),
    ...mine,
  ];
  const { cloudflare } = fleet.series;
  return {
    alerts: fleet.alerts,
    report: { ...fleet.report, projects: swap(fleet.report.projects, detail.report) },
    series: {
      ...fleet.series,
      projects: swap(fleet.series.projects, detail.series),
      cloudflare: cloudflare && {
        ...cloudflare,
        workers: others(cloudflare.workers, detail.workers),
        sites: others(cloudflare.sites, detail.sites),
        rum: others(cloudflare.rum, detail.rum),
      },
    },
  };
}
