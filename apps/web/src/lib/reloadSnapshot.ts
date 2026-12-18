/**
 * One-shot reload handoff: restores each slice once on the next boot.
 * The envelope stays until entries drain, so a mid-boot reload cannot consume it.
 */

const RELOAD_SNAPSHOT_STORAGE_KEY = "t3code:reload-snapshot:v1";
const RELOAD_SNAPSHOT_MAX_AGE_MS = 60_000;

interface ReloadSnapshotEnvelope {
  readonly savedAt: number;
  readonly entries: Record<string, unknown>;
}

export interface ReloadSnapshotParticipant<T = unknown> {
  readonly capture: () => T | undefined;
  readonly restore: (value: T) => void;
}

const participants = new Map<string, ReloadSnapshotParticipant>();
const beforeSnapshotFlushes = new Set<() => void>();
const afterSnapshotFlushes = new Set<() => void>();
const pendingRestoreEntries = new Map<string, unknown>();

let installed = false;
let restoredOnBoot = false;
let capturedForUnload = false;
let resetCaptureTimer: number | null = null;
let pendingSavedAt: number | null = null;

function readStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function persistPendingRestoreEntries(): void {
  const storage = readStorage();
  if (!storage) return;
  try {
    if (pendingRestoreEntries.size === 0) {
      storage.removeItem(RELOAD_SNAPSHOT_STORAGE_KEY);
      pendingSavedAt = null;
      return;
    }
    const envelope: ReloadSnapshotEnvelope = {
      savedAt: pendingSavedAt ?? Date.now(),
      entries: Object.fromEntries(pendingRestoreEntries),
    };
    storage.setItem(RELOAD_SNAPSHOT_STORAGE_KEY, JSON.stringify(envelope));
  } catch {
    // Best-effort: the in-memory pending entries still restore on this boot.
  }
}

function hydratePendingFromStorage(): void {
  if (restoredOnBoot) return;
  restoredOnBoot = true;
  const storage = readStorage();
  if (!storage) return;
  let raw: string | null = null;
  try {
    raw = storage.getItem(RELOAD_SNAPSHOT_STORAGE_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadSnapshotEnvelope> | null;
    if (
      !parsed ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > RELOAD_SNAPSHOT_MAX_AGE_MS ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      // Invalid or expired snapshots are cleared; valid ones stay in storage until
      // their entries drain, so a mid-boot reload re-hydrates them on the next boot.
      try {
        storage.removeItem(RELOAD_SNAPSHOT_STORAGE_KEY);
      } catch {
        // Ignore storage errors while discarding an unusable snapshot.
      }
      return;
    }
    pendingSavedAt = parsed.savedAt;
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (value !== undefined) pendingRestoreEntries.set(key, value);
    }
    if (pendingRestoreEntries.size === 0) persistPendingRestoreEntries();
  } catch {
    try {
      storage.removeItem(RELOAD_SNAPSHOT_STORAGE_KEY);
    } catch {
      // Ignore corrupted one-shot snapshot cleanup errors.
    }
  }
}

/**
 * Registers a state slice for one-shot reload handoff. If a matching entry from the just-completed
 * reload is waiting, it restores immediately (including for lazily-loaded route chunks).
 */
export function registerReloadSnapshotParticipant<T>(
  key: string,
  participant: ReloadSnapshotParticipant<T>,
): () => void {
  hydratePendingFromStorage();
  participants.set(key, participant as ReloadSnapshotParticipant);
  if (pendingRestoreEntries.has(key)) {
    const value = pendingRestoreEntries.get(key) as T;
    pendingRestoreEntries.delete(key);
    // Rewrite storage with only the entries still waiting (or clear it once drained),
    // preserving the original save time so the max-age is not extended by each drain.
    persistPendingRestoreEntries();
    try {
      participant.restore(value);
    } catch {
      // Never block boot if a snapshot slice shape changed across versions.
    }
  }
  return () => {
    if (participants.get(key) === (participant as ReloadSnapshotParticipant)) {
      participants.delete(key);
    }
  };
}

/** Runs synchronously right before participants capture (e.g. committing active voice previews). */
export function registerBeforeReloadSnapshot(flush: () => void): () => void {
  beforeSnapshotFlushes.add(flush);
  return () => beforeSnapshotFlushes.delete(flush);
}

/** Runs synchronously right after participants capture (e.g. flushing debounced storage/writes). */
export function registerAfterReloadSnapshot(flush: () => void): () => void {
  afterSnapshotFlushes.add(flush);
  return () => afterSnapshotFlushes.delete(flush);
}

/** Captures all registered ephemeral state into sessionStorage once for the imminent unload. */
export function captureReloadSnapshot(): void {
  if (capturedForUnload) return;
  capturedForUnload = true;
  if (typeof window !== "undefined") {
    if (resetCaptureTimer !== null) window.clearTimeout(resetCaptureTimer);
    // If an unload was cancelled by the user or browser, re-arm snapshot capture.
    resetCaptureTimer = window.setTimeout(() => {
      capturedForUnload = false;
      resetCaptureTimer = null;
    }, 1_500);
  }

  for (const flush of beforeSnapshotFlushes) {
    try {
      flush();
    } catch {
      // Best-effort pre-snapshot flush.
    }
  }

  const entries: Record<string, unknown> = {};
  for (const [key, participant] of participants) {
    try {
      const value = participant.capture();
      if (value !== undefined) entries[key] = value;
    } catch {
      // Skip failing participant instead of losing the rest of the snapshot.
    }
  }

  // Entries whose participant has not registered yet (e.g. a lazy chunk that triggered
  // this reload) must ride along, or capturing the registered slices would overwrite them.
  for (const [key, value] of pendingRestoreEntries) {
    if (!(key in entries)) entries[key] = value;
  }

  const storage = readStorage();
  if (storage && Object.keys(entries).length > 0) {
    try {
      const envelope: ReloadSnapshotEnvelope = { savedAt: Date.now(), entries };
      storage.setItem(RELOAD_SNAPSHOT_STORAGE_KEY, JSON.stringify(envelope));
    } catch {
      // Ignore storage quota errors.
    }
  }

  for (const flush of afterSnapshotFlushes) {
    try {
      flush();
    } catch {
      // Best-effort post-snapshot flush.
    }
  }
}

export function configureSafeReloadGuards(): void {
  if (typeof window !== "undefined") {
    const win = window as unknown as Record<string, unknown>;
    win.__t3PrepareForReload = () => {
      captureReloadSnapshot();
      return true;
    };
  }
}

/** Captures a one-shot reload snapshot (including active dictation handoff) and reloads. */
export function safeReloadWindow(): void {
  if (typeof window === "undefined") return;
  captureReloadSnapshot();
  window.location.reload();
}

export function installReloadSnapshot(): () => void {
  hydratePendingFromStorage();
  configureSafeReloadGuards();
  if (installed || typeof window === "undefined") {
    return () => undefined;
  }
  installed = true;
  const onUnload = () => captureReloadSnapshot();
  window.addEventListener("beforeunload", onUnload);
  window.addEventListener("pagehide", onUnload);
  return () => {
    window.removeEventListener("beforeunload", onUnload);
    window.removeEventListener("pagehide", onUnload);
    installed = false;
  };
}

/** Test-only helper to reset module state between unit tests. */
export function resetReloadSnapshotForTests(): void {
  participants.clear();
  beforeSnapshotFlushes.clear();
  afterSnapshotFlushes.clear();
  pendingRestoreEntries.clear();
  pendingSavedAt = null;
  restoredOnBoot = false;
  capturedForUnload = false;
  if (resetCaptureTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(resetCaptureTimer);
    resetCaptureTimer = null;
  }
}
