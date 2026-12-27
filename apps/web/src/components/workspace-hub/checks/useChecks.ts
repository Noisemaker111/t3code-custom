// What the Checks page reads from T3's own server, and what its address holds.
import type { CheckDetail, CheckRun, CheckSummary } from "@t3tools/shared/checkRuns";
import { useEffect, useRef, useState } from "react";

import { companionFetch } from "../../chat/ThreadCompanionApi";

export type ChecksSort = "newest" | "longest" | "checks";

export interface ChecksSearch {
  readonly run?: string;
  readonly sort?: ChecksSort;
  readonly repo?: string;
  readonly check?: string;
  readonly state?: string;
  readonly text?: string;
  readonly days?: number;
}

export function checksSearchFromUrl(raw: Record<string, unknown>): ChecksSearch {
  const word = (key: string) => {
    const value = raw[key];
    return typeof value === "string" && value ? { [key]: value } : {};
  };
  return {
    ...word("run"),
    ...word("repo"),
    ...word("check"),
    ...word("state"),
    ...word("text"),
    ...(raw["sort"] === "longest" || raw["sort"] === "checks" ? { sort: raw["sort"] } : {}),
    ...(Number(raw["days"]) > 0 ? { days: Number(raw["days"]) } : {}),
  };
}

export interface ChecksList {
  readonly total: number;
  readonly runs: ReadonlyArray<CheckRun>;
  readonly checks: ReadonlyArray<CheckSummary>;
  readonly size: { readonly runs: number; readonly waiting: number };
  readonly collecting: boolean;
  readonly last: { readonly at: number; readonly problems: ReadonlyArray<string> } | null;
}

export interface RunAnswer {
  readonly run: CheckDetail;
  /** The same check's latest runs, newest first. */
  readonly around: ReadonlyArray<CheckRun>;
}

const REFRESH_MS = 30_000;

/** Reads a path now and again while it is on screen; the last answer stays until the next. */
function useRead<T>(path: string | null, params: Record<string, string>, everyMs: number) {
  const query = new URLSearchParams(params).toString();
  const key = path && `${path}?${query}`;
  const [state, setState] = useState<{
    key: string;
    data: T | null;
    failed: boolean;
    at: number;
  } | null>(null);
  const again = useRef<() => void>(() => undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the T3 server while the page shows, and stops when it goes
  useEffect(() => {
    if (!path || !key) return;
    const stop = new AbortController();
    const read = () => {
      if (document.visibilityState !== "visible") return;
      companionFetch<T>(path, {
        searchParams: Object.fromEntries(new URLSearchParams(query)),
        init: { signal: stop.signal },
      }).then(
        (data) => setState({ key, data, failed: false, at: Date.now() }),
        () => {
          if (!stop.signal.aborted)
            setState((old) => ({ key, data: old?.data ?? null, failed: true, at: Date.now() }));
        },
      );
    };
    again.current = read;
    read();
    const timer = everyMs ? setInterval(read, everyMs) : undefined;
    return () => {
      stop.abort();
      clearInterval(timer);
    };
  }, [path, key, query, everyMs]);
  return {
    data: state?.data ?? null,
    failed: state?.failed ?? false,
    /** When the last answer came. */
    at: state?.at ?? 0,
    current: state?.key === key,
    refresh: () => again.current(),
  };
}

export function useChecksList(search: ChecksSearch, limit: number) {
  const { run: _run, days, sort, ...rest } = search;
  return useRead<ChecksList>(
    "/api/checks/list",
    {
      ...rest,
      limit: String(limit),
      ...(days ? { days: String(days) } : {}),
      ...(sort ? { sort } : {}),
    },
    REFRESH_MS,
  );
}

export const useCheckRun = (id: string | undefined) =>
  useRead<RunAnswer>(id ? "/api/checks/run" : null, { id: id ?? "" }, 0);

export const readLog = (id: string, part: string) =>
  companionFetch<{ text: string | null }>("/api/checks/log", { searchParams: { id, part } }).then(
    (r) => r.text,
  );
