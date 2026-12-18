import { useEffect, useState } from "react";

import { registerReloadSnapshotParticipant } from "../../lib/reloadSnapshot";
import {
  askThreadQuickAnswer,
  dismissThreadQuickAnswer,
  fetchOpenThreadAsks,
  fetchQuickAnswerCards,
  promoteThreadQuickAnswer,
  recordThreadHumanAsks,
  updateThreadAsk,
  type QuickAnswerCard,
  type ThreadUnresolvedAsk,
} from "./ThreadCompanionApi";

interface ThreadCompanionBucket {
  readonly threadId: string | null;
  readonly asks: ReadonlyArray<ThreadUnresolvedAsk>;
  readonly cards: ReadonlyArray<QuickAnswerCard>;
  readonly quickAskArmed: boolean;
  readonly pendingQuickQuestion: string | null;
}

const EMPTY_BUCKET: ThreadCompanionBucket = {
  threadId: null,
  asks: [],
  cards: [],
  quickAskArmed: false,
  pendingQuickQuestion: null,
};

const quickAskArmedByThread = new Map<string, boolean>();

registerReloadSnapshotParticipant<Record<string, boolean>>("quick-ask-armed", {
  capture: () => {
    const armed: Record<string, boolean> = {};
    for (const [key, value] of quickAskArmedByThread) {
      if (value) armed[key] = true;
    }
    return Object.keys(armed).length > 0 ? armed : undefined;
  },
  restore: (snapshot) => {
    if (!snapshot || typeof snapshot !== "object") return;
    for (const [key, value] of Object.entries(snapshot)) {
      if (value) quickAskArmedByThread.set(key, true);
    }
  },
});

export function useThreadCompanion(threadId: string | null) {
  const [bucket, setBucket] = useState<ThreadCompanionBucket>(() =>
    threadId && quickAskArmedByThread.get(threadId)
      ? { ...EMPTY_BUCKET, threadId, quickAskArmed: true }
      : EMPTY_BUCKET,
  );
  const [busyAskId, setBusyAskId] = useState<string | null>(null);

  const activeBucket =
    bucket.threadId === threadId
      ? bucket
      : threadId && quickAskArmedByThread.get(threadId)
        ? { ...EMPTY_BUCKET, threadId, quickAskArmed: true }
        : EMPTY_BUCKET;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches persisted companion asks and quick-answer cards for the active server thread
  useEffect(() => {
    if (!threadId) return;

    const controller = new AbortController();
    void Promise.all([
      fetchOpenThreadAsks(threadId, controller.signal).catch(() => []),
      fetchQuickAnswerCards(threadId, controller.signal).catch(() => []),
    ]).then(([nextAsks, nextCards]) => {
      if (controller.signal.aborted) return;
      setBucket((prev) => ({
        threadId,
        asks: nextAsks,
        cards: nextCards,
        quickAskArmed:
          prev.threadId === threadId
            ? prev.quickAskArmed
            : quickAskArmedByThread.get(threadId) === true,
        pendingQuickQuestion: prev.threadId === threadId ? prev.pendingQuickQuestion : null,
      }));
    });

    return () => {
      controller.abort();
    };
  }, [threadId]);

  const recordHumanPrompt = (text: string) => {
    if (!threadId || !text.trim()) return;
    void recordThreadHumanAsks(threadId, text)
      .then((nextAsks) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          asks: nextAsks,
        })),
      )
      .catch(() => {
        // non-blocking companion tracking
      });
  };

  const resolveAsk = (askId: string) => {
    if (!threadId) return;
    setBusyAskId(askId);
    void updateThreadAsk(threadId, askId, "resolved")
      .then((nextAsks) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          asks: nextAsks,
        })),
      )
      .finally(() => setBusyAskId((cur) => (cur === askId ? null : cur)));
  };

  const dismissAsk = (askId: string) => {
    if (!threadId) return;
    setBusyAskId(askId);
    void updateThreadAsk(threadId, askId, "dismissed")
      .then((nextAsks) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          asks: nextAsks,
        })),
      )
      .finally(() => setBusyAskId((cur) => (cur === askId ? null : cur)));
  };

  const toggleQuickAskArmed = () => {
    if (!threadId) return;
    setBucket((prev) => {
      const base = prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId };
      const nextArmed = !base.quickAskArmed;
      if (nextArmed) quickAskArmedByThread.set(threadId, true);
      else quickAskArmedByThread.delete(threadId);
      return { ...base, quickAskArmed: nextArmed };
    });
  };

  const setCards = (nextCards: ReadonlyArray<QuickAnswerCard>) => {
    if (!threadId) return;
    setBucket((prev) => ({
      ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
      cards: nextCards,
    }));
  };

  const runQuickAsk = (question: string, priorCardId?: string | null) => {
    const clean = question.trim();
    if (!threadId || !clean) return;
    quickAskArmedByThread.delete(threadId);
    setBucket((prev) => ({
      ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
      quickAskArmed: false,
      pendingQuickQuestion: clean,
    }));
    void askThreadQuickAnswer(threadId, clean, priorCardId)
      .then(({ cards: nextCards }) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          cards: nextCards,
          pendingQuickQuestion:
            prev.pendingQuickQuestion === clean ? null : prev.pendingQuickQuestion,
        })),
      )
      .catch(() => {
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          pendingQuickQuestion:
            prev.pendingQuickQuestion === clean ? null : prev.pendingQuickQuestion,
        }));
      });
  };

  const promoteCard = (card: QuickAnswerCard) => {
    if (!threadId) return;
    void promoteThreadQuickAnswer(threadId, card.cardId)
      .then((nextCards) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          cards: nextCards,
        })),
      )
      .catch(() => {});
  };

  const dismissCard = (cardId: string) => {
    if (!threadId) return;
    setBucket((prev) => {
      const base = prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId };
      return { ...base, cards: base.cards.filter((c) => c.cardId !== cardId) };
    });
    void dismissThreadQuickAnswer(threadId, cardId)
      .then((nextCards) =>
        setBucket((prev) => ({
          ...(prev.threadId === threadId ? prev : { ...EMPTY_BUCKET, threadId }),
          cards: nextCards,
        })),
      )
      .catch(() => {});
  };

  return {
    asks: activeBucket.asks,
    cards: activeBucket.cards,
    busyAskId,
    pendingQuickQuestion: activeBucket.pendingQuickQuestion,
    quickAskArmed: activeBucket.quickAskArmed,
    toggleQuickAskArmed,
    recordHumanPrompt,
    resolveAsk,
    dismissAsk,
    runQuickAsk,
    setCards,
    promoteCard,
    dismissCard,
  };
}
