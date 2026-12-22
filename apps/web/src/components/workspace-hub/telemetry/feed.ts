// Everything the Telemetry page reads. One section holds the list and the all-projects view, and
// each project's detail is its own, fetched when it is opened. What is kept shows at once; the hub
// answers with nothing, a patch or the section; nothing is asked while the page is hidden or closed.
import { useSyncExternalStore } from "react";

import { getHubApiBase, hubRequestInit, type FleetReportResponse } from "../hubApi";
import { applyPatch, type Patch } from "./patch";
import { recall, remember } from "./store";
import type { FleetSeries, ProjectSeries, RumSeries, SiteSeries, WorkerSeries } from "./types";

/** The telemetry loop rewrites its files about once a minute, so asking sooner only finds nothing. */
export const REFRESH_MS = 60_000;
/** After this many answers of "unchanged" the loop is probably stopped. */
const QUIET_AFTER = 3;
export const QUIET_REFRESH_MS = 5 * 60_000;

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
}

interface Entry {
  snapshot: Snapshot;
  rev: string;
  listeners: Set<() => void>;
  askedAt: number;
  unchanged: number;
  pending: boolean;
  recalled: Promise<void>;
}

const EMPTY: Snapshot = { value: null, checkedAt: 0, now: 0, failed: false };
const entries = new Map<string, Entry>();
let timer: ReturnType<typeof setTimeout> | undefined;

const dueAt = (entry: Entry) =>
  entry.askedAt + (entry.unchanged >= QUIET_AFTER ? QUIET_REFRESH_MS : REFRESH_MS);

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
  const query = new URLSearchParams();
  if (key) query.set("project", key);
  if (entry.rev) query.set("have", entry.rev);
  try {
    const response = await fetch(`${getHubApiBase()}/api/telemetry/page?${query}`, {
      cache: "no-store",
      ...hubRequestInit(),
    });
    if (response.status === 204) {
      entry.unchanged += 1;
      publish(entry, { checkedAt: Date.now(), failed: false });
    } else if (response.ok) {
      const body = (await response.json()) as
        | { rev: string; full: unknown }
        | { rev: string; from: string; patch: Patch };
      if ("patch" in body && body.from !== entry.rev) throw new Error("patch for another revision");
      const value = "full" in body ? body.full : applyPatch(entry.snapshot.value, body.patch);
      entry.rev = body.rev;
      entry.unchanged = 0;
      publish(entry, { value, checkedAt: Date.now(), failed: false });
      void remember({
        key,
        rev: body.rev,
        value,
        checkedAt: Date.now(),
        usedAt: Date.now(),
        bytes: JSON.stringify(value).length,
      });
    } else {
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

function entryFor(key: string): Entry {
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
export function watchSection(key: string, listener: () => void): () => void {
  const entry = entryFor(key);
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
const subscriberFor = (key: string) => {
  let known = subscribers.get(key);
  if (!known) {
    known = (listener) => watchSection(key, listener);
    subscribers.set(key, known);
  }
  return known;
};

export const sectionSnapshot = (key: string): Snapshot => entryFor(key).snapshot;

/** `""` is the whole fleet, a project's name its detail, null nothing. */
export function useSection(key: string | null): Snapshot {
  return useSyncExternalStore(
    key === null ? none : subscriberFor(key),
    () => (key === null ? EMPTY : sectionSnapshot(key)),
    () => EMPTY,
  );
}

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
