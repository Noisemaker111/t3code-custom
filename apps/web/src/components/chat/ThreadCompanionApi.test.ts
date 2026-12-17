import { describe, expect, it } from "vite-plus/test";

import {
  buildPromotedQuickAnswerPrompt,
  isUnambiguousQuickAsk,
  type QuickAnswerCard,
} from "./ThreadCompanionApi";

describe("ThreadCompanionApi", () => {
  it("routes unmistakable status checks to quick-ask and keeps instructions in main chat", () => {
    expect(isUnambiguousQuickAsk("still working?")).toBe(true);
    expect(isUnambiguousQuickAsk("did the workers finish?")).toBe(true);
    expect(isUnambiguousQuickAsk("what's left?")).toBe(true);
    expect(isUnambiguousQuickAsk("What\u2019s the progress")).toBe(true);
    expect(isUnambiguousQuickAsk("what was that error?")).toBe(true);

    expect(isUnambiguousQuickAsk("/compact")).toBe(false);
    expect(isUnambiguousQuickAsk("go ahead and fix that")).toBe(false);
    expect(isUnambiguousQuickAsk("stop the worker")).toBe(false);
    expect(isUnambiguousQuickAsk("what's left? also fix the login button")).toBe(false);
  });

  it("formats a promoted quick-answer card cleanly for the main composer", () => {
    const card: QuickAnswerCard = {
      cardId: "qa_1",
      threadId: "t_1",
      question: "what was that error?",
      answer: "The login test timed out waiting for the local relay.",
      model: "muse-ember-1.1",
      snapshotSummary: "",
      createdAt: "2026-12-16T20:00:00Z",
      promotedAt: null,
    };

    const promoted = buildPromotedQuickAnswerPrompt(card);
    expect(promoted).toContain("what was that error?");
    expect(promoted).toContain("The login test timed out waiting for the local relay.");
  });
});
