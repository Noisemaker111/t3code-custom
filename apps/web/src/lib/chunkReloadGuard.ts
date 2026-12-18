// Deploys and desktop server swaps can invalidate lazy chunks; one reload fetches the fresh index.
// A timestamp cooldown kept across boots: a chunk loaded after boot can fail on every visit,
// but repeated local rebuilds (which share APP_VERSION) must not break chunk recovery.
const CHUNK_RELOAD_GUARD_KEY = "t3code:chunk-load-reloaded";
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
  // Kept for call-site compatibility; recovery is keyed by time, not by build.
  _build: string | undefined = import.meta.env.APP_VERSION,
  now: () => number = () => Date.now(),
): boolean {
  try {
    const storage = getStorage();
    const currentTime = now();
    const previousReload = Number(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
    // Legacy values stored the build string (NaN here) and simply count as expired.
    if (!Number.isNaN(previousReload) && currentTime - previousReload < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    storage.setItem(CHUNK_RELOAD_GUARD_KEY, String(currentTime));
  } catch {
    // Without storage, the reload guard cannot prevent an infinite loop.
    return false;
  }
  reload();
  return true;
}

// Browsers cache a failed dynamic import per document, so only a reload can retry it.
const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module", // Chromium
  "error loading dynamically imported module", // Firefox
  "Importing a module script failed", // Safari
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : undefined;
  return (
    message !== undefined && CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

export const chunkLoadState = { reloadScheduled: false };

let pendingOptionalLoads = 0;
const optionalChunkErrors = new WeakSet<object>();
const requiredChunkLoadErrors = new WeakSet<object>();

/** Lets callers with a fallback handle a missing chunk without reloading the app. */
export async function loadOptionalChunk<T>(load: () => Promise<T>): Promise<T> {
  pendingOptionalLoads += 1;
  try {
    return await load();
  } catch (error) {
    if (typeof error === "object" && error !== null) optionalChunkErrors.add(error);
    throw error;
  } finally {
    pendingOptionalLoads -= 1;
  }
}

export function preloadChunk(load: () => Promise<unknown>): void {
  void loadOptionalChunk(load).catch(() => {});
}

/**
 * Marks errors from a user-initiated lazy chunk load as required so a concurrent
 * speculative preload of the same chunk cannot suppress the one-shot reload.
 */
export function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = load();
  } catch (error) {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  }
  return promise.catch((error: unknown) => {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  });
}

function scheduleChunkReload(): boolean {
  if (!reloadOnceForChunkLoadError()) return false;
  chunkLoadState.reloadScheduled = true;
  return true;
}

// Registered from the entry before main loads, so main-chunk and route-chunk failures share one decision.
export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (pendingOptionalLoads > 0 && typeof payload === "object" && payload !== null) {
      // Wait for the microtask checkpoint so the rejecting import's catch handler
      // can tag `payload` before deciding whether the failed chunk was optional.
      setTimeout(() => {
        if (optionalChunkErrors.has(payload) && !requiredChunkLoadErrors.has(payload)) return;
        scheduleChunkReload();
      }, 0);
      return;
    }
    if (scheduleChunkReload()) event.preventDefault();
  });
}
