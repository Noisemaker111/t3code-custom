import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  captureReloadSnapshot,
  installReloadSnapshot,
  registerAfterReloadSnapshot,
  registerBeforeReloadSnapshot,
  registerReloadSnapshotParticipant,
  resetReloadSnapshotForTests,
} from "./reloadSnapshot";

function installMockSessionStorage() {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
  vi.stubGlobal("window", {
    sessionStorage: storage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
  });
  return storage;
}

describe("reloadSnapshot", () => {
  beforeEach(() => {
    resetReloadSnapshotForTests();
  });

  afterEach(() => {
    resetReloadSnapshotForTests();
    vi.unstubAllGlobals();
  });

  it("snapshots ephemeral state on reload, restores it once on boot, and clears storage", () => {
    const storage = installMockSessionStorage();
    const order: string[] = [];

    let answers: Record<string, string> = { q1: "Yes, ship it" };
    registerBeforeReloadSnapshot(() => {
      order.push("before");
      answers = { ...answers, q2: "Spoken preview committed" };
    });
    registerAfterReloadSnapshot(() => {
      order.push("after");
    });
    registerReloadSnapshotParticipant("pending-user-input", {
      capture: () => {
        order.push("capture");
        return answers;
      },
      restore: () => undefined,
    });

    captureReloadSnapshot();
    expect(order).toEqual(["before", "capture", "after"]);
    expect(storage.getItem("t3code:reload-snapshot:v1")).not.toBeNull();

    // Simulate fresh boot after reload: hydrate keeps the envelope until the entry drains.
    resetReloadSnapshotForTests();
    installReloadSnapshot();
    expect(storage.getItem("t3code:reload-snapshot:v1")).not.toBeNull();

    let restored: Record<string, string> | null = null;
    registerReloadSnapshotParticipant<Record<string, string>>("pending-user-input", {
      capture: () => undefined,
      restore: (value) => {
        restored = value;
      },
    });
    expect(restored).toEqual({ q1: "Yes, ship it", q2: "Spoken preview committed" });
    // The only entry drained, so the one-shot key is now cleared.
    expect(storage.getItem("t3code:reload-snapshot:v1")).toBeNull();
  });

  it("survives a double boot when a lazy participant has not registered yet", () => {
    const storage = installMockSessionStorage();

    registerReloadSnapshotParticipant("early-slice", {
      capture: () => "early value",
      restore: () => undefined,
    });
    registerReloadSnapshotParticipant("lazy-slice", {
      capture: () => "lazy value",
      restore: () => undefined,
    });
    captureReloadSnapshot();
    expect(storage.getItem("t3code:reload-snapshot:v1")).not.toBeNull();

    // First boot after the reload: only the early participant registers (and drains).
    resetReloadSnapshotForTests();
    installReloadSnapshot();
    let restoredEarly: unknown;
    registerReloadSnapshotParticipant("early-slice", {
      capture: () => "early value",
      restore: (value) => {
        restoredEarly = value;
      },
    });
    expect(restoredEarly).toBe("early value");
    // The lazy entry is still pending, so it stays in storage for the next boot.
    const remaining = JSON.parse(storage.getItem("t3code:reload-snapshot:v1") ?? "{}") as {
      entries: Record<string, unknown>;
    };
    expect(remaining.entries).toEqual({ "lazy-slice": "lazy value" });

    // A chunk-recovery reload interrupts boot before the lazy chunk registers.
    resetReloadSnapshotForTests();
    installReloadSnapshot();
    let restoredLazy: unknown;
    let restoredEarlyAgain: unknown;
    registerReloadSnapshotParticipant("lazy-slice", {
      capture: () => undefined,
      restore: (value) => {
        restoredLazy = value;
      },
    });
    registerReloadSnapshotParticipant("early-slice", {
      capture: () => undefined,
      restore: (value) => {
        restoredEarlyAgain = value;
      },
    });
    expect(restoredLazy).toBe("lazy value");
    // The early slice already drained on the first boot, so it is not restored twice.
    expect(restoredEarlyAgain).toBeUndefined();
    expect(storage.getItem("t3code:reload-snapshot:v1")).toBeNull();
  });
});
