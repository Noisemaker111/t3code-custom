import { describe, expect, it } from "@effect/vitest";

import { resolveCompletionWake } from "./delegatedTaskModes.ts";

describe("resolveCompletionWake", () => {
  it("keeps the per-completion default for async delegations", () => {
    expect(resolveCompletionWake({})).toBe("always");
    expect(resolveCompletionWake({ mode: "async" })).toBe("always");
    expect(resolveCompletionWake({ mode: "async", wakeOn: "each" })).toBe("always");
  });

  it("maps wakeOn wave to settled_only for async delegations", () => {
    expect(resolveCompletionWake({ mode: "async", wakeOn: "wave" })).toBe("settled_only");
    expect(resolveCompletionWake({ wakeOn: "wave" })).toBe("settled_only");
  });

  it("keeps settled_only for blocking waits whatever wakeOn says", () => {
    expect(resolveCompletionWake({ mode: "wait" })).toBe("settled_only");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "each" })).toBe("settled_only");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "wave" })).toBe("settled_only");
  });

  it("rolls wave back to per-completion wakes when T3_WAVE_WAKE_OFF=1", () => {
    expect(resolveCompletionWake({ mode: "async", wakeOn: "wave" }, true)).toBe("always");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "wave" }, true)).toBe("settled_only");
  });
});
