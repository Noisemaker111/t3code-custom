import { describe, expect, it } from "@effect/vitest";

import { batchCompletionWake, resolveCompletionWake, taskPrompt } from "./delegatedTaskModes.ts";

describe("resolveCompletionWake", () => {
  it("defaults omitted wakeOn on async delegations to the wave barrier", () => {
    expect(resolveCompletionWake({})).toBe("wave_default");
    expect(resolveCompletionWake({ mode: "async" })).toBe("wave_default");
  });

  it("keeps explicit wakeOn each as per-completion wakes for async delegations", () => {
    expect(resolveCompletionWake({ mode: "async", wakeOn: "each" })).toBe("always");
  });

  it("maps wakeOn wave to wave_default for async delegations so completions wake even while parent run is live", () => {
    expect(resolveCompletionWake({ mode: "async", wakeOn: "wave" })).toBe("wave_default");
    expect(resolveCompletionWake({ wakeOn: "wave" })).toBe("wave_default");
  });

  it("maps batch wakeOn pipeline and wave to wave_default (and each to always)", () => {
    expect(batchCompletionWake("pipeline")).toBe("wave_default");
    expect(batchCompletionWake("wave")).toBe("wave_default");
    expect(batchCompletionWake("each")).toBe("always");
    expect(batchCompletionWake("wave", true)).toBe("always");
    expect(batchCompletionWake("pipeline", true)).toBe("wave_default");
  });

  it("keeps settled_only for blocking waits whatever wakeOn says", () => {
    expect(resolveCompletionWake({ mode: "wait" })).toBe("settled_only");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "each" })).toBe("settled_only");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "wave" })).toBe("settled_only");
  });

  it("rolls wave back to per-completion wakes when T3_WAVE_WAKE_OFF=1", () => {
    expect(resolveCompletionWake({}, true)).toBe("always");
    expect(resolveCompletionWake({ mode: "async" }, true)).toBe("always");
    expect(resolveCompletionWake({ mode: "async", wakeOn: "wave" }, true)).toBe("always");
    expect(resolveCompletionWake({ mode: "wait", wakeOn: "wave" }, true)).toBe("settled_only");
  });
});

describe("taskPrompt", () => {
  it("passes the task through untouched for general or omitted roles", () => {
    expect(taskPrompt({ task: "Review the diff." } as never)).toBe("Review the diff.");
    expect(taskPrompt({ task: "Review the diff.", role: "general" } as never)).toBe(
      "Review the diff.",
    );
  });

  it("prepends a concise role line for a plain task", () => {
    expect(taskPrompt({ task: "Review the diff.", role: "review" } as never)).toBe(
      "Role: review.\n\nReview the diff.",
    );
  });

  it("keeps a task that already starts with a role line untouched", () => {
    expect(taskPrompt({ task: "Role: review.\n\nReview the diff.", role: "review" } as never)).toBe(
      "Role: review.\n\nReview the diff.",
    );
  });

  it("keeps a task that already opens warmly exactly as written", () => {
    const warm =
      "Hey, take a look at this brief for Jon and dig in — let me know when it's wrapped up.";
    expect(taskPrompt({ task: warm, role: "implementation" } as never)).toBe(warm);
  });

  it("keeps a short brief-file pointer exactly as written", () => {
    const pointer = "Take a look: C:\\Users\\Jk101\\.handoffs\\demo\\brief.md";
    expect(taskPrompt({ task: pointer, role: "implementation" } as never)).toBe(pointer);
  });
});
