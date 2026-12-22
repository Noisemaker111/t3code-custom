import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { NextMoveDialogueBar } from "./NextMoveDialogueBar";
import { useNextMoveDialogue } from "./useNextMoveDialogue";
import {
  formatNextMoveAnswersMessage,
  getAnsweredQuestionIds,
  type NextMoveFacts,
  type NextMoveOption,
  type NextMoveQuestion,
  type NextMoveQuestionAnswer,
} from "./NextMoveApi";

const NO_FACTS: NextMoveFacts = {
  bgWorkRunning: false,
  lastExitCode: 0,
  checkPassed: true,
  failStreak: 0,
  openIncidents: 0,
  unverifiedClaim: false,
};

const SHOTS = "../../../../.t3/next-move-shots";

const SHUFFLED_OPTIONS: ReadonlyArray<NextMoveOption> = [
  { id: "opt-c", slot: 0, text: "Check the logs before touching anything" },
  { id: "opt-a", slot: 1, text: "Run the targeted unit tests" },
  { id: "opt-d", slot: 2, text: "Commit the changes locally" },
  { id: "opt-b", slot: 3, text: "Leave it as is for now" },
];

const ONE_OPTION: ReadonlyArray<NextMoveOption> = [
  { id: "opt-1", slot: 0, text: "Release all of it before 7 PM" },
];

const ONE_QUESTION: ReadonlyArray<NextMoveQuestion> = [
  {
    id: "q-gutters",
    label: "Gutters app",
    text: "Release all of it before 7 PM?",
    options: [
      { id: "wq-1", slot: 0, text: "Yes, release all of it" },
      { id: "wq-2", slot: 1, text: "Hold off" },
    ],
  },
];

const THREE_QUESTIONS: ReadonlyArray<NextMoveQuestion> = [
  {
    id: "q-gutters",
    label: "Gutters app",
    text: "Release all of it?",
    options: [
      { id: "wq-1", slot: 0, text: "Release all of it" },
      { id: "wq-2", slot: 1, text: "Hold off" },
    ],
  },
  {
    id: "q-site",
    label: "That site",
    text: "Mean to cancel it?",
    options: [
      { id: "wq-3", slot: 0, text: "No" },
      { id: "wq-4", slot: 1, text: "Yes" },
    ],
  },
  {
    id: "q-test",
    label: "Test machine",
    text: "Keep paying for it?",
    options: [
      { id: "wq-5", slot: 0, text: "Remove it" },
      { id: "wq-6", slot: 1, text: "Keep it" },
    ],
  },
];

// Tight height budgets measured against today's separate-card layout
// (before: desktop 0=86, 1opt=184, 4opt=226; phone 0=76, 1opt=178, 4opt=304).
const HEIGHT_BUDGETS = {
  desktop: {
    "0opt": 86,
    "1opt": 120,
    "4opt": 148,
    "1q": 120,
    "3q": 196,
  },
  phone: {
    "0opt": 76,
    "1opt": 120,
    "4opt": 180,
    "1q": 140,
    "3q": 252,
  },
} as const;

function UnifiedComposerFrame(props: {
  readonly options?: ReadonlyArray<NextMoveOption>;
  readonly questions?: ReadonlyArray<NextMoveQuestion>;
  readonly draft?: string;
  readonly answers?: Readonly<Record<string, NextMoveQuestionAnswer>>;
  readonly onToggleQuestionOption?: (questionId: string, option: NextMoveOption) => void;
  readonly onChangeQuestionCustomText?: (questionId: string, text: string) => void;
  readonly onDismissQuestion?: (questionId: string) => void;
  readonly onAccept?: (option: NextMoveOption) => void;
  readonly onEdit?: (option: NextMoveOption) => void;
  readonly onCancelConfirm?: (option: NextMoveOption) => void;
  readonly onDismiss?: () => void;
  readonly now?: () => number;
}) {
  const options = props.options ?? [];
  const questions = props.questions ?? [];
  const hasSlot = options.length > 0 || questions.length > 0;
  const hasDraft = (props.draft ?? "").length > 0;

  return (
    <div className="flex min-h-screen flex-col justify-end bg-background p-3 sm:p-4">
      <div data-testid="reply-area" className="relative mx-auto w-full max-w-3xl">
        <ComposerSurface.Shell>
          <ComposerSurface.Host>
            <div className={composerMainSurfaceClassName()}>
              <div data-chat-composer-surface="true" className="rounded-2xl">
                {hasSlot ? (
                  <NextMoveDialogueBar
                    options={options}
                    questions={questions}
                    {...(props.answers ? { answers: props.answers } : {})}
                    onAccept={props.onAccept ?? (() => {})}
                    {...(props.onEdit ? { onEdit: props.onEdit } : {})}
                    {...(props.onToggleQuestionOption
                      ? { onToggleQuestionOption: props.onToggleQuestionOption }
                      : {})}
                    {...(props.onChangeQuestionCustomText
                      ? { onChangeQuestionCustomText: props.onChangeQuestionCustomText }
                      : {})}
                    {...(props.onDismissQuestion
                      ? { onDismissQuestion: props.onDismissQuestion }
                      : {})}
                    onCancelConfirm={props.onCancelConfirm ?? (() => {})}
                    onDismiss={props.onDismiss ?? (() => {})}
                    {...(props.now ? { now: props.now } : {})}
                  />
                ) : null}
                <div
                  data-chat-composer-body="true"
                  className={
                    hasSlot
                      ? "px-3 pt-1.5 pb-1.5 sm:px-4 sm:pt-2 sm:pb-2"
                      : "px-3 pt-2.5 pb-1.5 sm:px-4 sm:pt-4 sm:pb-2"
                  }
                >
                  <div
                    className={
                      hasDraft
                        ? "max-h-36 overflow-y-auto text-sm leading-5 text-foreground"
                        : "min-h-6 text-sm leading-6 text-placeholder"
                    }
                  >
                    {hasDraft ? props.draft : "Ask anything. @ files, $ skills, / commands"}
                  </div>
                </div>
                <div className="flex items-center justify-between px-2 pb-1.5 sm:pb-2">
                  <div className="size-7 rounded-full border border-border/60" />
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">Opus 5.6</span>
                    <div className="size-7 rounded-full bg-message-action" />
                  </div>
                </div>
              </div>
            </div>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      </div>
    </div>
  );
}

describe("NextMoveDialogueBar", () => {
  it("renders inline flat options with two-click 350ms confirm, Esc cancel, and no heading or tags", async () => {
    let clock = 1000;
    const onAccept = vi.fn();
    const onEdit = vi.fn();
    const onCancelConfirm = vi.fn();
    const onDismiss = vi.fn();

    await page.viewport(1280, 720);
    const screen = await render(
      <div>
        <UnifiedComposerFrame
          options={SHUFFLED_OPTIONS}
          onAccept={onAccept}
          onEdit={onEdit}
          onCancelConfirm={onCancelConfirm}
          onDismiss={onDismiss}
          now={() => clock}
        />
        <button type="button">Outside area</button>
      </div>,
    );

    const bar = screen.getByTestId("next-move-dialogue-bar").element();
    // Options live inside the single composer surface with no nested card heading or kind tags.
    expect(bar.closest('[data-chat-composer-surface="true"]')).not.toBeNull();
    expect(bar.textContent).not.toContain("Next move");
    expect(bar.textContent).not.toContain("Type your own");
    expect(bar.querySelector("[data-testid='next-move-kind']")).toBeNull();

    const buttons = [0, 1, 2, 3].map(
      (i) => screen.getByTestId(`next-move-option-${i}`).element() as HTMLButtonElement,
    );
    expect(buttons.map((el) => el.textContent)).toEqual([
      "1Check the logs before touching anything",
      "2Run the targeted unit tests",
      "3Commit the changes locally",
      "4Leave it as is for now",
    ]);

    buttons[1]!.click();
    await expect
      .element(screen.getByTestId("next-move-option-1"))
      .toHaveAttribute("data-armed", "true");
    expect(onAccept).not.toHaveBeenCalled();

    clock += 200;
    buttons[1]!.click();
    expect(onAccept).not.toHaveBeenCalled();

    clock += 200;
    buttons[1]!.click();
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith(SHUFFLED_OPTIONS[1]);

    buttons[0]!.click();
    await expect
      .element(screen.getByTestId("next-move-option-0"))
      .toHaveAttribute("data-armed", "true");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect
      .element(screen.getByTestId("next-move-option-0"))
      .toHaveAttribute("data-armed", "false");
    expect(onCancelConfirm).toHaveBeenCalledWith(SHUFFLED_OPTIONS[0]);

    buttons[2]!.click();
    await expect
      .element(screen.getByTestId("next-move-option-2"))
      .toHaveAttribute("data-armed", "true");
    screen
      .getByRole("button", { name: "Outside area" })
      .element()
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await expect
      .element(screen.getByTestId("next-move-option-2"))
      .toHaveAttribute("data-armed", "false");
    expect(onCancelConfirm).toHaveBeenCalledWith(SHUFFLED_OPTIONS[2]);

    const cancelCallsBeforeEdit = onCancelConfirm.mock.calls.length;
    buttons[1]!.click();
    await expect
      .element(screen.getByTestId("next-move-option-1"))
      .toHaveAttribute("data-armed", "true");
    (screen.getByTestId("next-move-edit-armed").element() as HTMLButtonElement).click();
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(SHUFFLED_OPTIONS[1]);
    expect(onCancelConfirm).toHaveBeenCalledTimes(cancelCallsBeforeEdit);
    expect(onDismiss).not.toHaveBeenCalled();

    await page.viewport(390, 844);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth + 1,
    );
    await screen.unmount();
  });

  it("answers multiple open questions, keeps skipped ones open, and combines free text", async () => {
    let sent = "";
    function Harness() {
      const [questions, setQuestions] = useState(THREE_QUESTIONS);
      const [answers, setAnswers] = useState<Record<string, NextMoveQuestionAnswer>>({});
      const freeText = "Also wait to talk to me until I message you.";
      return (
        <div>
          <UnifiedComposerFrame
            questions={questions}
            draft={freeText}
            answers={answers}
            onToggleQuestionOption={(qid, opt) =>
              setAnswers((prev) => ({
                ...prev,
                [qid]: { optionId: opt.id, optionText: opt.text, customText: "" },
              }))
            }
            onChangeQuestionCustomText={(qid, text) =>
              setAnswers((prev) => ({ ...prev, [qid]: { customText: text } }))
            }
          />
          <button
            type="button"
            data-testid="send-combined"
            onClick={() => {
              const ids = getAnsweredQuestionIds(questions, answers);
              sent = formatNextMoveAnswersMessage(questions, answers, freeText);
              setQuestions((prev) => prev.filter((q) => !ids.includes(q.id)));
              setAnswers({});
            }}
          >
            Send
          </button>
        </div>
      );
    }

    await page.viewport(1280, 720);
    const screen = await render(<Harness />);
    // Pick chip on Q1 ("Gutters app") and type custom on Q2 ("That site"), skip Q3 ("Test machine").
    (screen.getByTestId("next-move-q0-option-0").element() as HTMLButtonElement).click();
    (screen.getByTestId("next-move-q1-other").element() as HTMLButtonElement).click();
    await expect.element(screen.getByTestId("next-move-q1-custom")).toBeVisible();
    await page.getByTestId("next-move-q1-custom").fill("No, keep it");
    (screen.getByTestId("send-combined").element() as HTMLButtonElement).click();

    expect(sent).toBe(
      [
        "- Gutters app: Release all of it",
        "- That site (Mean to cancel it?): No, keep it",
        "",
        "Also wait to talk to me until I message you.",
      ].join("\n"),
    );
    // Answered questions went away; skipped Q3 stayed open.
    await expect.element(screen.getByTestId("next-move-question-0")).toBeVisible();
    expect(screen.getByTestId("next-move-question-0").element().textContent).toContain(
      "Test machine",
    );
    expect(document.querySelector("[data-testid='next-move-question-1']")).toBeNull();
    await screen.unmount();
  });

  it("stays within the unified height budgets and captures after screenshots", async () => {
    document.documentElement.classList.add("dark");
    const longDraft =
      "Wait, we aren't always in this chat, so hold off briefing me every time a worker finishes. Also please check why the message count between helpers keeps piling up instead of getting summarized, and make sure we keep the live swap logs so we can actually inspect what happened.";
    const measured: Record<string, Record<string, number>> = {};

    for (const vp of [
      { name: "desktop", w: 1280, h: 720 },
      { name: "phone", w: 390, h: 844 },
    ] as const) {
      measured[vp.name] = {};
      await page.viewport(vp.w, vp.h);

      for (const scenario of [
        { key: "0opt", options: [], questions: [], draft: "" },
        { key: "1opt", options: ONE_OPTION, questions: [], draft: "" },
        { key: "4opt", options: SHUFFLED_OPTIONS, questions: [], draft: "" },
        { key: "1q", options: [], questions: ONE_QUESTION, draft: "" },
        { key: "3q", options: [], questions: THREE_QUESTIONS, draft: "" },
        {
          key: "3q-long-draft",
          options: [],
          questions: THREE_QUESTIONS,
          draft: longDraft,
        },
      ] as const) {
        const screen = await render(
          <UnifiedComposerFrame
            options={scenario.options}
            questions={scenario.questions}
            draft={scenario.draft}
            {...(scenario.key === "3q-long-draft"
              ? {
                  answers: {
                    "q-gutters": { optionId: "wq-1", optionText: "Release all of it" },
                    "q-site": { optionId: "wq-3", optionText: "No" },
                  },
                }
              : {})}
          />,
        );
        await expect.element(screen.getByTestId("reply-area")).toBeVisible();
        const area = screen.getByTestId("reply-area").element();
        const areaH = Math.round(area.getBoundingClientRect().height);
        measured[vp.name]![scenario.key] = areaH;
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          document.documentElement.clientWidth + 1,
        );
        const budget = HEIGHT_BUDGETS[vp.name][scenario.key as keyof typeof HEIGHT_BUDGETS.desktop];
        if (budget !== undefined) {
          expect(
            areaH,
            `${vp.name} ${scenario.key}: ${areaH}px exceeds budget ${budget}px`,
          ).toBeLessThanOrEqual(budget);
        }
        if (import.meta.env.VITE_CAPTURE_NEXT_MOVE_SHOTS === "1") {
          await page.screenshot({ path: `${SHOTS}/after-${vp.name}-${scenario.key}.png` });
        }
        await screen.unmount();
      }
    }
    console.log("AFTER_HEIGHTS=" + JSON.stringify(measured));
  });

  it("prefers questions over flat options, hides stale bar on send, and forwards outgoing messages", async () => {
    const calls: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, window.location.origin).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ pathname, body });
      if (pathname === "/api/ettin/next-move") {
        return Response.json({
          ok: true,
          show: true,
          impressionId: `imp-${String(body.runId ?? "")}`,
          modelVersion: "next-move-writer-v2",
          options: SHUFFLED_OPTIONS,
          questions: THREE_QUESTIONS.slice(0, 2),
        });
      }
      return Response.json({ ok: true });
    });

    function HookHarness(props: { readonly runId: string }) {
      const nm = useNextMoveDialogue({
        enabled: true,
        threadId: "thread-reg-1",
        completedRunId: props.runId,
        project: "HQ",
        lastAssistantText: "Two questions waiting.",
        facts: NO_FACTS,
      });
      return (
        <div>
          <UnifiedComposerFrame
            options={nm.options}
            questions={nm.questions}
            answers={nm.answers}
            onToggleQuestionOption={nm.toggleQuestionOption}
            onChangeQuestionCustomText={nm.setQuestionCustomText}
            onDismissQuestion={nm.dismissQuestion}
            onAccept={nm.acceptOption}
            onCancelConfirm={nm.logCancelConfirm}
            onDismiss={nm.dismiss}
          />
          <button
            type="button"
            data-testid="send-free-text"
            onClick={() => nm.notifyFreeTextSend("Go ahead with both")}
          >
            Send free text
          </button>
          <button
            type="button"
            data-testid="send-partial"
            onClick={() => nm.consumeSendMessage("")}
          >
            Send partial
          </button>
        </div>
      );
    }

    try {
      await page.viewport(1280, 720);
      const screen = await render(<HookHarness runId="run-1" />);
      try {
        // Questions take priority over flat 1-4 options when Ettin returns both.
        const bar = screen.getByTestId("next-move-dialogue-bar");
        await expect.element(bar).toHaveAttribute("data-mode", "questions");
        expect(bar.element().querySelector("[data-testid='next-move-option-0']")).toBeNull();

        // Pure free-text send during question mode hides the stale bar immediately and sends feedback.
        (screen.getByTestId("send-free-text").element() as HTMLButtonElement).click();
        await expect.element(bar).not.toBeInTheDocument();
        expect(
          calls.some(
            (c) => c.pathname === "/api/ettin/next-move/feedback" && c.body.action === "free_text",
          ),
        ).toBe(true);

        // Sending again while no bar is active forwards directly to /api/ettin/next-move/message.
        (screen.getByTestId("send-free-text").element() as HTMLButtonElement).click();
        await vi.waitFor(() => {
          expect(
            calls.some(
              (c) =>
                c.pathname === "/api/ettin/next-move/message" &&
                c.body.threadId === "thread-reg-1" &&
                c.body.sentText === "Go ahead with both",
            ),
          ).toBe(true);
        });

        // Partial answer on a new run also hides the bar immediately until Ettin re-checks.
        await screen.rerender(<HookHarness runId="run-2" />);
        await expect
          .element(screen.getByTestId("next-move-dialogue-bar"))
          .toHaveAttribute("data-mode", "questions");
        (screen.getByTestId("next-move-q0-option-0").element() as HTMLButtonElement).click();
        await expect
          .element(screen.getByTestId("next-move-q0-option-0"))
          .toHaveAttribute("aria-pressed", "true");
        (screen.getByTestId("send-partial").element() as HTMLButtonElement).click();
        await expect.element(screen.getByTestId("next-move-dialogue-bar")).not.toBeInTheDocument();
      } finally {
        await screen.unmount();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
