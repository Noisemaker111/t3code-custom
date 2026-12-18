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

    // Simulate fresh boot after reload: restore reads & immediately removes the one-shot key.
    resetReloadSnapshotForTests();
    installReloadSnapshot();
    expect(storage.getItem("t3code:reload-snapshot:v1")).toBeNull();

    let restored: Record<string, string> | null = null;
    registerReloadSnapshotParticipant<Record<string, string>>("pending-user-input", {
      capture: () => undefined,
      restore: (value) => {
        restored = value;
      },
    });
    expect(restored).toEqual({ q1: "Yes, ship it", q2: "Spoken preview committed" });
  });
});
