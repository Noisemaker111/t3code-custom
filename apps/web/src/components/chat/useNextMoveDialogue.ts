import { useEffect, useRef, useState } from "react";

import {
  fetchNextMove,
  formatNextMoveAnswersMessage,
  getAnsweredQuestionIds,
  resolveQuestionAnswerText,
  sendNextMoveFeedback,
  sendNextMoveMessage,
  type NextMoveFacts,
  type NextMoveFeedbackAction,
  type NextMoveOption,
  type NextMoveQuestion,
  type NextMoveQuestionAnswer,
} from "./NextMoveApi";

const NEXT_MOVE_PENDING_RETRY_MS = 1500;
const NEXT_MOVE_PENDING_MAX_ASKS = 40;

interface NextMoveImpression {
  readonly runKey: string;
  readonly threadId: string;
  readonly runId: string;
  readonly impressionId: string;
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly questions: ReadonlyArray<NextMoveQuestion>;
  readonly shownAtMs: number;
}

interface PendingEdit {
  readonly runKey: string;
  readonly option: NextMoveOption;
}

export interface UseNextMoveDialogueInput {
  readonly enabled: boolean;
  readonly threadId: string | null;
  readonly completedRunId: string | null;
  readonly project?: string | null;
  readonly lastAssistantText: string;
  readonly facts: NextMoveFacts;
  /** Called if a question disappears while the user has unsent typed text inside it. */
  readonly onRescueDraft?: (text: string) => void;
}

export interface UseNextMoveDialogueResult {
  readonly visible: boolean;
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly questions: ReadonlyArray<NextMoveQuestion>;
  readonly answers: Readonly<Record<string, NextMoveQuestionAnswer>>;
  readonly hasSelectedAnswers: boolean;
  readonly impressionId: string | null;
  readonly acceptOption: (option: NextMoveOption) => void;
  readonly beginEditOption: (option: NextMoveOption) => void;
  readonly beginTypeOwn: () => void;
  readonly toggleQuestionOption: (questionId: string, option: NextMoveOption) => void;
  readonly setQuestionCustomText: (questionId: string, text: string) => void;
  readonly dismissQuestion: (questionId: string) => void;
  readonly logCancelConfirm: (option: NextMoveOption) => void;
  readonly dismiss: () => void;
  readonly notifyFreeTextSend: (sentText: string) => void;
  readonly consumeSendMessage: (freeText: string) => {
    readonly text: string;
    readonly answeredCount: number;
  };
}

export function useNextMoveDialogue(input: UseNextMoveDialogueInput): UseNextMoveDialogueResult {
  const [impression, setImpression] = useState<NextMoveImpression | null>(null);
  const [dismissedRunKey, setDismissedRunKey] = useState<string | null>(null);
  const [hiddenRunKey, setHiddenRunKey] = useState<string | null>(null);
  const [dismissedQuestionsByRun, setDismissedQuestionsByRun] = useState<
    Readonly<Record<string, ReadonlyArray<string>>>
  >({});
  const [answersByThread, setAnswersByThread] = useState<
    Readonly<Record<string, Readonly<Record<string, NextMoveQuestionAnswer>>>>
  >({});

  const fetchedRunKeyRef = useRef<string | null>(null);
  const terminalFeedbackSentRef = useRef<string | null>(null);
  const pendingEditRef = useRef<PendingEdit | null>(null);
  const factsRef = useRef(input.facts);
  const lastAssistantTextRef = useRef(input.lastAssistantText);
  const projectRef = useRef(input.project);
  const onRescueDraftRef = useRef(input.onRescueDraft);
  const answersByThreadRef = useRef(answersByThread);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest context snapshots available to the per-run fetch effect without refetching on unrelated updates
  useEffect(() => {
    factsRef.current = input.facts;
    lastAssistantTextRef.current = input.lastAssistantText;
    projectRef.current = input.project;
    onRescueDraftRef.current = input.onRescueDraft;
    answersByThreadRef.current = answersByThread;
  });

  const activeRunKey =
    input.enabled && input.threadId && input.completedRunId
      ? `${input.threadId}:${input.completedRunId}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches one blind next-move impression from the authenticated server proxy per completed (threadId, runId)
  useEffect(() => {
    if (!activeRunKey || !input.threadId || !input.completedRunId) {
      return;
    }
    if (fetchedRunKeyRef.current === activeRunKey) {
      return;
    }
    fetchedRunKeyRef.current = activeRunKey;
    const threadId = input.threadId;
    const runId = input.completedRunId;
    const controller = new AbortController();

    const ask = () =>
      fetchNextMove(
        {
          threadId,
          runId,
          ...(projectRef.current ? { project: projectRef.current } : {}),
          lastAssistantText: lastAssistantTextRef.current,
          facts: factsRef.current,
        },
        controller.signal,
      );
    // Ettin writes the bar when the turn ends; while it is still writing, ask again.
    const askUntilWritten = async () => {
      for (let attempt = 0; ; attempt += 1) {
        const res = await ask();
        if (!res.pending || attempt >= NEXT_MOVE_PENDING_MAX_ASKS || controller.signal.aborted) {
          return res;
        }
        await new Promise((resolve) => setTimeout(resolve, NEXT_MOVE_PENDING_RETRY_MS));
      }
    };

    void askUntilWritten().then((res) => {
      if (controller.signal.aborted) return;
      if (!res.ok || res.impressionId === "") {
        setImpression((prev) => (prev?.runKey === activeRunKey ? null : prev));
        return;
      }

      // Rescue any half-typed inline answer if its question disappeared on the new response.
      const prevThreadAnswers = answersByThreadRef.current[threadId];
      if (prevThreadAnswers) {
        const nextIds = new Set(res.questions.map((q) => q.id));
        const rescued: string[] = [];
        for (const [qid, ans] of Object.entries(prevThreadAnswers)) {
          const custom = ans.customText?.trim() ?? "";
          if (custom.length > 0 && !nextIds.has(qid)) {
            rescued.push(custom);
          }
        }
        if (rescued.length > 0) {
          onRescueDraftRef.current?.(rescued.join("\n"));
          setAnswersByThread((prev) => {
            const existing = prev[threadId];
            if (!existing) return prev;
            const kept: Record<string, NextMoveQuestionAnswer> = {};
            for (const [qid, ans] of Object.entries(existing)) {
              if (nextIds.has(qid)) kept[qid] = ans;
            }
            return { ...prev, [threadId]: kept };
          });
        }
      }

      setImpression({
        runKey: activeRunKey,
        threadId,
        runId,
        impressionId: res.impressionId,
        options: res.options,
        questions: res.questions,
        shownAtMs: Date.now(),
      });
    });

    return () => {
      controller.abort();
      if (fetchedRunKeyRef.current === activeRunKey) {
        fetchedRunKeyRef.current = null;
      }
    };
  }, [activeRunKey, input.threadId, input.completedRunId]);

  const activeImpression =
    activeRunKey !== null &&
    impression !== null &&
    impression.runKey === activeRunKey &&
    dismissedRunKey !== activeRunKey
      ? impression
      : null;

  const currentImpression =
    activeImpression !== null && hiddenRunKey !== activeRunKey ? activeImpression : null;

  const hiddenQuestionIds = new Set(
    activeRunKey !== null ? (dismissedQuestionsByRun[activeRunKey] ?? []) : [],
  );
  const visibleQuestions =
    currentImpression?.questions.filter((q) => !hiddenQuestionIds.has(q.id)) ?? [];
  const visibleOptions = visibleQuestions.length === 0 ? (currentImpression?.options ?? []) : [];

  const threadAnswers = input.threadId !== null ? (answersByThread[input.threadId] ?? {}) : {};
  const hasSelectedAnswers = visibleQuestions.some(
    (q) => resolveQuestionAnswerText(threadAnswers[q.id]).length > 0,
  );

  const sendFeedback = (
    target: NextMoveImpression,
    action: NextMoveFeedbackAction,
    extra?: {
      readonly selectedId?: string;
      readonly selectedSlot?: number;
      readonly editedText?: string;
      readonly sentText?: string;
    },
  ) => {
    const latencyMs = Math.max(0, Date.now() - target.shownAtMs);
    if (action !== "cancel_confirm") {
      if (terminalFeedbackSentRef.current === target.impressionId && target.impressionId !== "") {
        return;
      }
      terminalFeedbackSentRef.current = target.impressionId;
      pendingEditRef.current = null;
    }
    void sendNextMoveFeedback({
      impressionId: target.impressionId,
      threadId: target.threadId,
      runId: target.runId,
      action,
      latencyMs,
      ...extra,
    });
  };

  const acceptOption = (option: NextMoveOption) => {
    if (!activeImpression) return;
    sendFeedback(activeImpression, "accept", {
      selectedId: option.id,
      selectedSlot: option.slot,
      sentText: option.text,
    });
    setDismissedRunKey(activeImpression.runKey);
  };

  const beginEditOption = (option: NextMoveOption) => {
    if (!activeImpression) return;
    pendingEditRef.current = { runKey: activeImpression.runKey, option };
    setHiddenRunKey(activeImpression.runKey);
  };

  const beginTypeOwn = () => {
    if (!activeImpression) return;
    pendingEditRef.current = null;
    setHiddenRunKey(activeImpression.runKey);
  };

  const toggleQuestionOption = (questionId: string, option: NextMoveOption) => {
    const threadId = input.threadId;
    if (!threadId) return;
    setAnswersByThread((prev) => {
      const existing = prev[threadId] ?? {};
      const current = existing[questionId];
      if (current?.optionId === option.id && !current.customText?.trim()) {
        const next = { ...existing };
        delete next[questionId];
        return { ...prev, [threadId]: next };
      }
      return {
        ...prev,
        [threadId]: {
          ...existing,
          [questionId]: { optionId: option.id, optionText: option.text, customText: "" },
        },
      };
    });
  };

  const setQuestionCustomText = (questionId: string, text: string) => {
    const threadId = input.threadId;
    if (!threadId) return;
    setAnswersByThread((prev) => {
      const existing = prev[threadId] ?? {};
      const current = existing[questionId];
      return {
        ...prev,
        [threadId]: {
          ...existing,
          [questionId]: {
            ...(current?.optionId && text.length === 0
              ? { optionId: current.optionId, optionText: current.optionText }
              : {}),
            customText: text,
          },
        },
      };
    });
  };

  const dismissQuestion = (questionId: string) => {
    if (!activeImpression) return;
    const threadId = activeImpression.threadId;
    const existingAnswer = answersByThread[threadId]?.[questionId];
    const custom = existingAnswer?.customText?.trim() ?? "";
    if (custom.length > 0) {
      onRescueDraftRef.current?.(custom);
    }
    setAnswersByThread((prev) => {
      const existing = prev[threadId];
      if (!existing || !(questionId in existing)) return prev;
      const next = { ...existing };
      delete next[questionId];
      return { ...prev, [threadId]: next };
    });
    const nextHidden = [...(dismissedQuestionsByRun[activeImpression.runKey] ?? []), questionId];
    setDismissedQuestionsByRun((prev) => ({
      ...prev,
      [activeImpression.runKey]: nextHidden,
    }));
    if (activeImpression.questions.every((q) => nextHidden.includes(q.id))) {
      sendFeedback(activeImpression, "dismiss");
      setDismissedRunKey(activeImpression.runKey);
    }
  };

  const logCancelConfirm = (option: NextMoveOption) => {
    if (!activeImpression) return;
    sendFeedback(activeImpression, "cancel_confirm", {
      selectedId: option.id,
      selectedSlot: option.slot,
    });
  };

  const dismiss = () => {
    if (!activeImpression) return;
    if (activeImpression.options.length === 0 && activeImpression.questions.length === 0) return;
    sendFeedback(activeImpression, "dismiss");
    setDismissedRunKey(activeImpression.runKey);
  };

  const notifyFreeTextSend = (sentText: string) => {
    const trimmed = sentText.trim();
    if (!activeImpression) {
      if (input.threadId && trimmed.length > 0) {
        void sendNextMoveMessage({
          threadId: input.threadId,
          sentText: trimmed,
          source: "jon_typed",
          ...(projectRef.current ? { project: projectRef.current } : {}),
        });
      }
      return;
    }
    const pendingEdit = pendingEditRef.current;
    if (pendingEdit && pendingEdit.runKey === activeImpression.runKey) {
      const unchanged = trimmed === pendingEdit.option.text.trim();
      sendFeedback(activeImpression, unchanged ? "accept" : "edit", {
        selectedId: pendingEdit.option.id,
        selectedSlot: pendingEdit.option.slot,
        ...(unchanged ? {} : { editedText: sentText }),
        sentText,
      });
    } else {
      sendFeedback(activeImpression, "free_text", { sentText });
    }
    // Never keep stale options/questions on screen after Jon sends a message;
    // Ettin's outgoing-message reader updates the open-question ledger for the next turn.
    setDismissedRunKey(activeImpression.runKey);
  };

  const consumeSendMessage = (freeText: string) => {
    if (!activeImpression || visibleQuestions.length === 0) {
      if (freeText.trim().length > 0) {
        notifyFreeTextSend(freeText);
      }
      return { text: freeText, answeredCount: 0 };
    }
    const answeredIds = getAnsweredQuestionIds(visibleQuestions, threadAnswers);
    if (answeredIds.length === 0) {
      if (freeText.trim().length > 0) {
        notifyFreeTextSend(freeText);
      }
      return { text: freeText, answeredCount: 0 };
    }
    const combined = formatNextMoveAnswersMessage(visibleQuestions, threadAnswers, freeText);
    const threadId = activeImpression.threadId;
    const firstQuestion = visibleQuestions.find((q) => q.id === answeredIds[0]);
    const firstAnswer = firstQuestion ? threadAnswers[firstQuestion.id] : undefined;
    const usedCustom = (firstAnswer?.customText?.trim() ?? "").length > 0;
    const isMixedWithFreeText = freeText.trim().length > 0;

    sendFeedback(activeImpression, usedCustom || isMixedWithFreeText ? "edit" : "accept", {
      ...(firstAnswer?.optionId ? { selectedId: firstAnswer.optionId } : {}),
      sentText: combined,
    });

    setAnswersByThread((prev) => {
      const existing = prev[threadId];
      if (!existing) return prev;
      const next = { ...existing };
      for (const id of answeredIds) delete next[id];
      return { ...prev, [threadId]: next };
    });

    const nextHidden = [
      ...new Set([...(dismissedQuestionsByRun[activeImpression.runKey] ?? []), ...answeredIds]),
    ];
    setDismissedQuestionsByRun((prev) => ({
      ...prev,
      [activeImpression.runKey]: nextHidden,
    }));
    // Hide the current bar immediately on send so remaining questions are re-checked
    // against the outgoing message before being offered again.
    setDismissedRunKey(activeImpression.runKey);
    return { text: combined, answeredCount: answeredIds.length };
  };

  return {
    visible: visibleQuestions.length > 0 || visibleOptions.length > 0,
    options: visibleOptions,
    questions: visibleQuestions,
    answers: threadAnswers,
    hasSelectedAnswers,
    impressionId: currentImpression?.impressionId ?? null,
    acceptOption,
    beginEditOption,
    beginTypeOwn,
    toggleQuestionOption,
    setQuestionCustomText,
    dismissQuestion,
    logCancelConfirm,
    dismiss,
    notifyFreeTextSend,
    consumeSendMessage,
  };
}
