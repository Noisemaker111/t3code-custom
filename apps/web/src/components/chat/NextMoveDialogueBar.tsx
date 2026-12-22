import { useGT } from "gt-react";
import { CornerDownLeftIcon, PencilIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import type { NextMoveOption, NextMoveQuestion, NextMoveQuestionAnswer } from "./NextMoveApi";

const NEXT_MOVE_CONFIRM_DEBOUNCE_MS = 350;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.closest("[contenteditable='true']") !== null;
}

export function NextMoveDialogueBar(props: {
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly questions?: ReadonlyArray<NextMoveQuestion>;
  readonly answers?: Readonly<Record<string, NextMoveQuestionAnswer>>;
  readonly onAccept: (option: NextMoveOption) => void;
  readonly onEdit?: (option: NextMoveOption) => void;
  readonly onToggleQuestionOption?: (questionId: string, option: NextMoveOption) => void;
  readonly onChangeQuestionCustomText?: (questionId: string, text: string) => void;
  readonly onDismissQuestion?: (questionId: string) => void;
  readonly onCancelConfirm: (option: NextMoveOption) => void;
  readonly onDismiss: () => void;
  readonly onTypeOwn?: () => void;
  readonly onSubmitSelected?: () => void;
  readonly confirmDebounceMs?: number;
  readonly now?: () => number;
}) {
  const gt = useGT();
  const debounceMs = props.confirmDebounceMs ?? NEXT_MOVE_CONFIRM_DEBOUNCE_MS;
  const readNow = props.now ?? Date.now;
  const questions = props.questions ?? [];
  const answers = props.answers ?? {};
  const isQuestionMode = questions.length > 0;

  const containerRef = useRef<HTMLElement | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [openCustomIds, setOpenCustomIds] = useState<ReadonlyArray<string>>([]);
  const effectiveArmedId =
    !isQuestionMode && armedId !== null && props.options.some((opt) => opt.id === armedId)
      ? armedId
      : null;
  const armedAtRef = useRef<number>(0);

  const propsRef = useRef(props);
  const armedIdRef = useRef<string | null>(effectiveArmedId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest props and armed slot into refs for document-level hotkey and outside-click handlers
  useEffect(() => {
    propsRef.current = props;
    armedIdRef.current = effectiveArmedId;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles outside click cancellation and 1-4 / Esc dialogue hotkeys when not typing
  useEffect(() => {
    const getNow = () => (propsRef.current.now ?? Date.now)();
    const getDebounceMs = () => propsRef.current.confirmDebounceMs ?? NEXT_MOVE_CONFIRM_DEBOUNCE_MS;

    const disarmCurrent = (reportCancel: boolean) => {
      const currentId = armedIdRef.current;
      if (currentId === null) return;
      const option = propsRef.current.options.find((opt) => opt.id === currentId);
      armedIdRef.current = null;
      armedAtRef.current = 0;
      setArmedId(null);
      if (reportCancel && option) {
        propsRef.current.onCancelConfirm(option);
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (armedIdRef.current === null) return;
      const root = containerRef.current;
      if (!root) return;
      if (event.target instanceof Node && root.contains(event.target)) return;
      disarmCurrent(true);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && armedIdRef.current !== null) {
        event.preventDefault();
        event.stopPropagation();
        disarmCurrent(true);
        return;
      }
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isTypingTarget(event.target)
      ) {
        return;
      }
      const keyNum = Number(event.key);
      if (keyNum >= 1 && keyNum <= 4 && Number.isInteger(keyNum)) {
        const currentQuestions = propsRef.current.questions ?? [];
        if (currentQuestions.length === 1) {
          const single = currentQuestions[0]!;
          const option = single.options[keyNum - 1];
          if (!option) return;
          event.preventDefault();
          propsRef.current.onToggleQuestionOption?.(single.id, option);
          return;
        }
        if (currentQuestions.length > 1) return;
        const option = propsRef.current.options[keyNum - 1];
        if (!option) return;
        event.preventDefault();
        if (armedIdRef.current === option.id) {
          if (getNow() - armedAtRef.current >= getDebounceMs()) {
            armedIdRef.current = null;
            armedAtRef.current = 0;
            setArmedId(null);
            propsRef.current.onAccept(option);
          }
          return;
        }
        const prev = propsRef.current.options.find((opt) => opt.id === armedIdRef.current);
        if (prev) {
          propsRef.current.onCancelConfirm(prev);
        }
        armedIdRef.current = option.id;
        armedAtRef.current = getNow();
        setArmedId(option.id);
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  if (!isQuestionMode && props.options.length === 0) return null;

  const handleFlatClick = (option: NextMoveOption) => {
    const currentArmedId = armedIdRef.current;
    if (currentArmedId === option.id) {
      // Ignore rapid second clicks inside the debounce window to prevent accidental sends.
      if (readNow() - armedAtRef.current < debounceMs) {
        return;
      }
      armedIdRef.current = null;
      armedAtRef.current = 0;
      setArmedId(null);
      props.onAccept(option);
      return;
    }
    const previous = props.options.find((opt) => opt.id === currentArmedId);
    if (previous) {
      props.onCancelConfirm(previous);
    }
    armedIdRef.current = option.id;
    armedAtRef.current = readNow();
    setArmedId(option.id);
  };

  const toggleCustomOpen = (questionId: string) => {
    setOpenCustomIds((prev) =>
      prev.includes(questionId) ? prev.filter((id) => id !== questionId) : [...prev, questionId],
    );
  };

  if (isQuestionMode) {
    return (
      <section
        ref={containerRef}
        aria-label={gt`Open questions`}
        data-testid="next-move-dialogue-bar"
        data-mode="questions"
        className="max-h-[38dvh] overflow-y-auto border-b border-border/55 px-2.5 py-1.5 max-sm:px-2 max-sm:py-1 sm:px-3.5"
      >
        <div className="flex flex-col gap-1">
          {questions.map((question, index) => {
            const answer = answers[question.id];
            const customText = answer?.customText ?? "";
            const customActive = customText.trim().length > 0;
            const customOpen = openCustomIds.includes(question.id) || customActive;

            return (
              <div
                key={question.id}
                data-testid={`next-move-question-${index}`}
                data-question-id={question.id}
                className={cn(
                  "flex items-start gap-1 text-xs leading-tight",
                  index > 0 && "border-t border-border/35 pt-1",
                )}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
                  <span className="min-w-0 shrink text-foreground">
                    <span className="font-medium">{question.label}</span>
                    <span className="text-muted-foreground"> {question.text}</span>
                  </span>
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    {question.options.map((option, optIdx) => {
                      const selected = !customActive && answer?.optionId === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          data-testid={`next-move-q${index}-option-${optIdx}`}
                          data-slot={option.slot}
                          aria-pressed={selected}
                          onClick={() => props.onToggleQuestionOption?.(question.id, option)}
                          className={cn(
                            "inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-left text-xs leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-9 pointer-coarse:px-2.5",
                            selected
                              ? "border-primary/70 bg-primary/15 font-medium text-foreground"
                              : "border-border/70 bg-muted/35 text-foreground/90 hover:border-primary/45 hover:bg-accent/55",
                          )}
                        >
                          <span className="break-words">{option.text}</span>
                        </button>
                      );
                    })}
                    {customOpen ? (
                      <input
                        type="text"
                        data-testid={`next-move-q${index}-custom`}
                        aria-label={gt`Your answer for ${{ label: question.label }}`}
                        value={customText}
                        placeholder={gt`Your answer…`}
                        autoFocus={!customActive}
                        onChange={(event) =>
                          props.onChangeQuestionCustomText?.(question.id, event.target.value)
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            if (customText.length === 0) {
                              setOpenCustomIds((prev) => prev.filter((id) => id !== question.id));
                            } else {
                              event.currentTarget.blur();
                            }
                          } else if (
                            event.key === "Enter" &&
                            (event.metaKey || event.ctrlKey) &&
                            props.onSubmitSelected
                          ) {
                            event.preventDefault();
                            props.onSubmitSelected();
                          }
                        }}
                        className="h-6 min-w-28 flex-1 rounded-md border border-border/75 bg-background/80 px-2 text-xs text-foreground placeholder:text-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:h-9 max-sm:text-base pointer-coarse:h-9 pointer-coarse:text-base sm:max-w-48"
                      />
                    ) : (
                      <button
                        type="button"
                        data-testid={`next-move-q${index}-other`}
                        aria-label={gt`Type your own answer for ${{ label: question.label }}`}
                        onClick={() => toggleCustomOpen(question.id)}
                        className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground pointer-coarse:min-h-9 pointer-coarse:px-2.5"
                      >
                        <PencilIcon className="size-3" />
                        <span>{gt`Other`}</span>
                      </button>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    props.onDismissQuestion
                      ? props.onDismissQuestion(question.id)
                      : props.onDismiss()
                  }
                  aria-label={gt`Dismiss ${{ label: question.label }}`}
                  className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/75 transition-colors hover:bg-muted/60 hover:text-foreground pointer-coarse:size-8"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  const armedOption =
    effectiveArmedId !== null
      ? (props.options.find((opt) => opt.id === effectiveArmedId) ?? null)
      : null;

  return (
    <section
      ref={containerRef}
      aria-label={gt`Reply options`}
      data-testid="next-move-dialogue-bar"
      data-mode="options"
      className="border-b border-border/55 px-2.5 py-1.5 max-sm:px-2 max-sm:py-1 sm:px-3.5"
    >
      {/* Strictly preserve Ettin's received array order — no rank, percentage, or category tags. */}
      <div className="flex items-start gap-1">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 max-sm:grid max-sm:grid-cols-2 max-sm:items-stretch">
          {props.options.map((option, index) => {
            const isArmed = effectiveArmedId === option.id;
            return (
              <button
                key={option.id}
                type="button"
                data-testid={`next-move-option-${index}`}
                data-slot={option.slot}
                data-armed={isArmed ? "true" : "false"}
                aria-pressed={isArmed}
                onClick={() => handleFlatClick(option)}
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-left text-xs leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:gap-1 max-sm:leading-4 pointer-coarse:min-h-9 pointer-coarse:px-2.5 max-sm:pointer-coarse:px-2",
                  props.options.length % 2 === 1 &&
                    index === props.options.length - 1 &&
                    "max-sm:col-span-2",
                  isArmed
                    ? "border-primary bg-primary/14 font-medium text-foreground"
                    : "border-border/70 bg-muted/35 text-foreground/90 hover:border-primary/45 hover:bg-accent/55",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "text-3xs font-medium tabular-nums",
                    isArmed ? "text-primary" : "text-muted-foreground/80",
                  )}
                >
                  {index + 1}
                </span>
                <span className="break-words">{option.text}</span>
                {isArmed ? <CornerDownLeftIcon className="size-3 shrink-0 text-primary" /> : null}
              </button>
            );
          })}
          {armedOption !== null && props.onEdit ? (
            <button
              type="button"
              data-testid="next-move-edit-armed"
              aria-label={gt`Edit selected reply`}
              onClick={() => {
                armedIdRef.current = null;
                armedAtRef.current = 0;
                setArmedId(null);
                props.onEdit?.(armedOption);
              }}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground max-sm:col-span-2 max-sm:justify-self-start pointer-coarse:min-h-9 pointer-coarse:px-2.5"
            >
              <PencilIcon className="size-3" />
              <span>{gt`Edit`}</span>
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => {
            armedIdRef.current = null;
            armedAtRef.current = 0;
            setArmedId(null);
            props.onDismiss();
          }}
          aria-label={gt`Dismiss reply options`}
          className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/75 transition-colors hover:bg-muted/60 hover:text-foreground pointer-coarse:size-8"
        >
          <XIcon className="size-3" />
        </button>
      </div>
    </section>
  );
}
