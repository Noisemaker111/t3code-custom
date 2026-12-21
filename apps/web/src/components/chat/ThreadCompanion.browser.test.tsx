import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { QuickAnswerCards } from "./QuickAnswerCards";
import type { QuickAnswerCard, ThreadUnresolvedAsk } from "./ThreadCompanionApi";
import { ThreadOpenAsksBar } from "./ThreadOpenAsksBar";

const SAMPLE_ASKS: ReadonlyArray<ThreadUnresolvedAsk> = [
  {
    askId: "ask_1",
    threadId: "thread_demo",
    sourceMessageId: "msg_1",
    sourceQuote:
      "Keep track of everything I asked for so nothing gets dropped when the chat gets long.",
    fullSourceText:
      "Keep track of everything I asked for so nothing gets dropped when the chat gets long.",
    status: "open",
    createdAt: "2026-12-16T20:00:00Z",
    resolvedAt: null,
    resolvedNote: null,
  },
  {
    askId: "ask_2",
    threadId: "thread_demo",
    sourceMessageId: "msg_2",
    sourceQuote:
      "Remove Ember Router from the model picker and route it at the system layer instead.",
    fullSourceText:
      "Remove Ember Router from the model picker and route it at the system layer instead.",
    status: "open",
    createdAt: "2026-12-16T20:02:00Z",
    resolvedAt: null,
    resolvedNote: null,
  },
  {
    askId: "ask_3",
    threadId: "thread_demo",
    sourceMessageId: "msg_3",
    sourceQuote: "Add a quick-answer card for fast questions without interrupting the main chat.",
    fullSourceText:
      "Add a quick-answer card for fast questions without interrupting the main chat.",
    status: "open",
    createdAt: "2026-12-16T20:03:00Z",
    resolvedAt: null,
    resolvedNote: null,
  },
];

const SAMPLE_CARD: QuickAnswerCard = {
  cardId: "qa_1",
  threadId: "thread_demo",
  question: "still working?",
  answer:
    "Yes — the server tests all passed and the web bundle is compiling right now. No errors so far, and your three open asks are still tracked.",
  model: "muse-ember-1.1",
  snapshotSummary: "",
  createdAt: "2026-12-16T20:05:00Z",
  promotedAt: null,
};

function CompanionHarness(props: {
  readonly onResolve: (id: string) => void;
  readonly onDismissAsk: (id: string) => void;
  readonly onFollowUp: (q: string, priorId: string) => void;
  readonly onPromote: (card: QuickAnswerCard) => void;
  readonly onDismissCard: (id: string) => void;
}) {
  return (
    <div className="dark min-h-screen bg-background p-4 text-foreground">
      <div className="mx-auto max-w-3xl">
        <ThreadOpenAsksBar
          asks={SAMPLE_ASKS}
          onResolve={props.onResolve}
          onDismiss={props.onDismissAsk}
        />
        <QuickAnswerCards
          cards={[SAMPLE_CARD]}
          pendingQuestion={null}
          quickAskArmed={false}
          onToggleQuickAskArmed={() => {}}
          onFollowUp={props.onFollowUp}
          onPromote={props.onPromote}
          onDismiss={props.onDismissCard}
        />
        <div className="rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          Reply to main thread…
        </div>
      </div>
    </div>
  );
}

describe("ThreadCompanion UI", () => {
  it("expands open asks, handles quick-answer follow-up and promotion, and fits desktop + phone cleanly", async () => {
    const onResolve = vi.fn();
    const onDismissAsk = vi.fn();
    const onFollowUp = vi.fn();
    const onPromote = vi.fn();
    const onDismissCard = vi.fn();

    await page.viewport(1280, 720);
    const screen = await render(
      <CompanionHarness
        onResolve={onResolve}
        onDismissAsk={onDismissAsk}
        onFollowUp={onFollowUp}
        onPromote={onPromote}
        onDismissCard={onDismissCard}
      />,
    );

    expect(screen.getByText(/Remove Ember Router from the model picker/i)).toBeTruthy();

    // Check zero horizontal overflow at desktop width
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth + 1,
    );

    if (import.meta.env.VITE_CAPTURE_COMPANION_SHOTS === "1") {
      await page.screenshot({ path: "../../../../companion-desktop-dark.png" });
    }

    // Check phone width (390px) — zero horizontal overflow
    await page.viewport(390, 844);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth + 1,
    );

    if (import.meta.env.VITE_CAPTURE_COMPANION_SHOTS === "1") {
      await page.screenshot({ path: "../../../../companion-phone-dark.png" });
    }

    // Test interactive controls
    await screen.getByRole("button", { name: /Follow up/i }).click();
    const followUpInput = screen.getByPlaceholder(/Ask a quick follow-up/i);
    await followUpInput.fill("how long left?");
    await screen.getByRole("button", { name: /^Ask$/i }).click();
    expect(onFollowUp).toHaveBeenCalledWith("how long left?", "qa_1");

    await screen.getByRole("button", { name: /Send to main chat/i }).click();
    expect(onPromote).toHaveBeenCalledTimes(1);

    // An open ask's actions stay folded until its strip is hovered or focused.
    await screen.getByText(/Keep track of everything I asked for/i).hover();
    await screen
      .getByRole("button", { name: /^Send$/i })
      .first()
      .click();
    expect(onResolve).toHaveBeenCalledWith("ask_1");
  });
});
