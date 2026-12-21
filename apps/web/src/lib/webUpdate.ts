/**
 * Checks `/release.json` against `<meta name="t3-release">` on start, focus,
 * visibility return, and a light interval while visible. Unknown stays
 * `"unknown"` and never offers a bogus update; reload is always user-clicked.
 */

export const WEB_RELEASE_STAMP_URL = "/release.json";
export const WEB_RELEASE_META_NAME = "t3-release";
export const WEB_UPDATE_POLL_INTERVAL_MS = 30_000;

export interface WebReleaseStamp {
  readonly version: string;
  readonly sha: string;
}

export type WebUpdateCheckResult =
  | { readonly status: "current"; readonly live: WebReleaseStamp }
  | { readonly status: "available"; readonly live: WebReleaseStamp }
  | { readonly status: "unknown" };

const SHA_PATTERN = /^[a-f0-9]{6,64}$/i;

function isValidStamp(value: unknown): value is WebReleaseStamp {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.version === "string" &&
    candidate.version.trim().length > 0 &&
    typeof candidate.sha === "string" &&
    SHA_PATTERN.test(candidate.sha.trim())
  );
}

/** Reads the running build hash stamped into `index.html` by `releaseStampPlugin`. */
export function readRunningWebReleaseSha(
  doc: Pick<Document, "querySelector"> | undefined = typeof document !== "undefined"
    ? document
    : undefined,
): string | null {
  const content = doc
    ?.querySelector(`meta[name="${WEB_RELEASE_META_NAME}"]`)
    ?.getAttribute("content")
    ?.trim();
  if (!content || !SHA_PATTERN.test(content)) return null;
  return content;
}

export interface CheckForWebUpdateOptions {
  readonly runningSha: string | null;
  readonly url?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

/** Fetches the live `/release.json` bypassing HTTP caches and compares it to `runningSha`. */
export async function checkForWebUpdate({
  runningSha,
  url = WEB_RELEASE_STAMP_URL,
  fetchImpl = typeof fetch !== "undefined" ? fetch : undefined,
  now = () => Date.now(),
}: CheckForWebUpdateOptions): Promise<WebUpdateCheckResult> {
  if (!runningSha || !fetchImpl) return { status: "unknown" };
  try {
    const separator = url.includes("?") ? "&" : "?";
    const response = await fetchImpl(`${url}${separator}_=${now()}`, {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return { status: "unknown" };
    const payload: unknown = await response.json();
    if (!isValidStamp(payload)) return { status: "unknown" };
    const live: WebReleaseStamp = {
      version: payload.version.trim(),
      sha: payload.sha.trim(),
    };
    return live.sha === runningSha ? { status: "current", live } : { status: "available", live };
  } catch {
    return { status: "unknown" };
  }
}

export interface WatchForWebUpdateOptions {
  readonly runningSha: string | null;
  readonly onUpdateAvailable: (live: WebReleaseStamp) => void;
  readonly intervalMs?: number;
  readonly url?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly win?: Pick<Window, "addEventListener" | "removeEventListener">;
  readonly doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
}

export interface WebUpdateWatcher {
  readonly start: () => Promise<WebUpdateCheckResult>;
  readonly checkNow: () => Promise<WebUpdateCheckResult>;
  readonly stop: () => void;
}

/**
 * Watches `/release.json` on start, window focus, tab visibility return, and a
 * periodic interval while the tab is visible.
 */
export function watchForWebUpdate({
  runningSha,
  onUpdateAvailable,
  intervalMs = WEB_UPDATE_POLL_INTERVAL_MS,
  url = WEB_RELEASE_STAMP_URL,
  fetchImpl,
  now,
  win = typeof window !== "undefined" ? window : undefined,
  doc = typeof document !== "undefined" ? document : undefined,
}: WatchForWebUpdateOptions): WebUpdateWatcher {
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<WebUpdateCheckResult> | null = null;
  let lastNotifiedSha: string | null = null;

  const checkNow = async (): Promise<WebUpdateCheckResult> => {
    if (stopped || !runningSha) return { status: "unknown" };
    if (inFlight) return inFlight;
    const run = checkForWebUpdate({
      runningSha,
      url,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(now ? { now } : {}),
    }).then((result) => {
      if (!stopped && result.status === "available" && result.live.sha !== lastNotifiedSha) {
        lastNotifiedSha = result.live.sha;
        onUpdateAvailable(result.live);
      }
      return result;
    });
    inFlight = run.finally(() => {
      if (inFlight === run) inFlight = null;
    });
    return inFlight;
  };

  const onFocus = () => {
    void checkNow();
  };

  const onVisibilityChange = () => {
    if (doc?.visibilityState === "visible") {
      void checkNow();
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    win?.removeEventListener("focus", onFocus);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };

  const start = async (): Promise<WebUpdateCheckResult> => {
    if (!runningSha || stopped) return { status: "unknown" };
    win?.addEventListener("focus", onFocus);
    doc?.addEventListener("visibilitychange", onVisibilityChange);
    if (intervalMs > 0) {
      timer = setInterval(() => {
        if (!doc || doc.visibilityState === "visible") {
          void checkNow();
        }
      }, intervalMs);
    }
    return checkNow();
  };

  return { start, checkNow, stop };
}

/** Reloads the page to activate the latest bundle. */
export function applyWebUpdate(
  reload: () => void = () => {
    window.location.reload();
  },
): void {
  reload();
}
