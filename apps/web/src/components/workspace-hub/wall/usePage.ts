// One page's section from the hub, and the two ways it can be unavailable said in words.
import { REFRESH_MS, useSection } from "../telemetry/feed";

export function usePage<T>(path: string, everyMs = REFRESH_MS) {
  const snapshot = useSection(path, everyMs);
  const data = snapshot.value as T | null;
  const notices = snapshot.missing
    ? ["The data service on this computer is older than this page. Restart it to fill the page."]
    : snapshot.failed
      ? [
          data
            ? "The data service on this computer is not answering. These are saved numbers."
            : "The data service on this computer is not answering.",
        ]
      : [];
  return { data, notices, checkedAt: snapshot.checkedAt, now: snapshot.now };
}
