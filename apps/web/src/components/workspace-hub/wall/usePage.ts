// One page's section, and the two ways it can be unavailable said in words.
import { REFRESH_MS, useSection } from "../telemetry/feed";

/** A page's section on T3's server, with days cut where this device's day ends. */
export const pagePath = (page: string, asked: Record<string, string> = {}) =>
  `/api/pages/${page}?${new URLSearchParams({
    ...asked,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })}`;

export function usePage<T>(path: string, everyMs = REFRESH_MS) {
  const snapshot = useSection(path, everyMs);
  const data = snapshot.value as T | null;
  const source = path.startsWith("/api/pages/") ? "T3's server" : "The data service on Jon's PC";
  const notices = snapshot.missing
    ? [`${source} is older than this page. Upgrade it to fill the page.`]
    : snapshot.failed
      ? [`${source} is not answering.${data ? " These are saved numbers." : ""}`]
      : [];
  return { data, notices, checkedAt: snapshot.checkedAt, now: snapshot.now };
}
