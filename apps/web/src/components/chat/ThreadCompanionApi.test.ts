import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildPromotedQuickAnswerPrompt,
  routeThreadPrompt,
  type QuickAnswerCard,
} from "./ThreadCompanionApi";

const card: QuickAnswerCard = {
  cardId: "qa_1",
  threadId: "t_1",
  question: "still working?",
  answer: "Still running — one worker is auditing the UI layout right now.",
  model: "muse-ember-1.1",
  snapshotSummary: "",
  createdAt: "2026-12-16T20:00:00Z",
  promotedAt: null,
};

function installTestBrowser() {
  vi.stubGlobal("window", {
    location: new URL("http://localhost/"),
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ThreadCompanionApi", () => {
  beforeEach(() => {
    installTestBrowser();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns side_lane cards from the route-prompt endpoint in a single call", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ route: "side_lane", reason: "status-only", card, cards: [card] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await routeThreadPrompt("t_1", "still working?");

    expect(result.route).toBe("side_lane");
    expect(result.reason).toBe("status-only");
    expect(result.card?.cardId).toBe("qa_1");
    expect(result.cards?.length).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toContain("/api/thread-companion/route-prompt");
    expect(init.method).toBe("POST");
    expect(String(init.body)).toContain('"threadId":"t_1"');
    expect(String(init.body)).toContain("still working?");
    expect(init.signal).toBeDefined();
  });

  it("passes main_chat through from the route-prompt endpoint", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ route: "main_chat", reason: "instruction-requires-work" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await routeThreadPrompt("t_1", "go ahead and fix that login bug");

    expect(result.route).toBe("main_chat");
    expect(result.reason).toBe("instruction-requires-work");
    expect(result.cards).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails open to main_chat on backend error, timeout, and HTTP 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("The operation was aborted due to timeout");
      }),
    );
    await expect(routeThreadPrompt("t_1", "still working?")).resolves.toEqual({
      route: "main_chat",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "not found" }, 404)),
    );
    await expect(routeThreadPrompt("t_1", "still working?")).resolves.toEqual({
      route: "main_chat",
    });
  });

  it("formats a promoted quick-answer card cleanly for the main composer", () => {
    const promoted = buildPromotedQuickAnswerPrompt(card);
    expect(promoted).toContain("still working?");
    expect(promoted).toContain("Still running — one worker is auditing the UI layout right now.");
  });
});
