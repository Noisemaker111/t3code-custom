import { useEffect, useRef, useState } from "react";

import {
  fetchNextMove,
  sendNextMoveFeedback,
  type NextMoveFacts,
  type NextMoveFeedbackAction,
  type NextMoveOption,
} from "./NextMoveApi";

const NEXT_MOVE_PENDING_RETRY_MS = 1500;
const NEXT_MOVE_PENDING_MAX_ASKS = 40;

interface NextMoveImpression {
  readonly runKey: string;
  readonly threadId: string;
  readonly runId: string;
  readonly impressionId: string;
  readonly options: ReadonlyArray<NextMoveOption>;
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
}

export interface UseNextMoveDialogueResult {
  readonly visible: boolean;
  readonly options: ReadonlyArray<NextMoveOption>;
  readonly impressionId: string | null;
  readonly acceptOption: (option: NextMoveOption) => void;
  readonly beginEditOption: (option: NextMoveOption) => void;
  readonly beginTypeOwn: () => void;
  readonly logCancelConfirm: (option: NextMoveOption) => void;
  readonly dismiss: () => void;
  readonly notifyFreeTextSend: (sentText: string) => void;
}

export function useNextMoveDialogue(input: UseNextMoveDialogueInput): UseNextMoveDialogueResult {
  const [impression, setImpression] = useState<NextMoveImpression | null>(null);
  const [dismissedRunKey, setDismissedRunKey] = useState<string | null>(null);
  const [hiddenRunKey, setHiddenRunKey] = useState<string | null>(null);

  const fetchedRunKeyRef = useRef<string | null>(null);
  const terminalFeedbackSentRef = useRef<string | null>(null);
  const pendingEditRef = useRef<PendingEdit | null>(null);
  const factsRef = useRef(input.facts);
  const lastAssistantTextRef = useRef(input.lastAssistantText);
  const projectRef = useRef(input.project);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest context snapshots available to the per-run fetch effect without refetching on unrelated updates
  useEffect(() => {
    factsRef.current = input.facts;
    lastAssistantTextRef.current = input.lastAssistantText;
    projectRef.current = input.project;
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
      setImpression({
        runKey: activeRunKey,
        threadId,
        runId,
        impressionId: res.impressionId,
        options: res.options,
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

  // Hide the bar visually while keeping the impression alive so the upcoming send logs `edit` (+0.4) or `accept` (+1.0).
  const beginEditOption = (option: NextMoveOption) => {
    if (!activeImpression) return;
    pendingEditRef.current = { runKey: activeImpression.runKey, option };
    setHiddenRunKey(activeImpression.runKey);
  };

  // Hide the bar visually without firing `dismiss` (-0.25) so typing and sending captures `free_text` (-0.15 + prompt text).
  const beginTypeOwn = () => {
    if (!activeImpression) return;
    pendingEditRef.current = null;
    setHiddenRunKey(activeImpression.runKey);
  };

  const logCancelConfirm = (option: NextMoveOption) => {
    if (!activeImpression) return;
    sendFeedback(activeImpression, "cancel_confirm", {
      selectedId: option.id,
      selectedSlot: option.slot,
    });
  };

  const dismiss = () => {
    if (!activeImpression || activeImpression.options.length === 0) return;
    sendFeedback(activeImpression, "dismiss");
    setDismissedRunKey(activeImpression.runKey);
  };

  const notifyFreeTextSend = (sentText: string) => {
    if (!activeImpression) return;
    const pendingEdit = pendingEditRef.current;
    if (pendingEdit && pendingEdit.runKey === activeImpression.runKey) {
      const unchanged = sentText.trim() === pendingEdit.option.text.trim();
      sendFeedback(activeImpression, unchanged ? "accept" : "edit", {
        selectedId: pendingEdit.option.id,
        selectedSlot: pendingEdit.option.slot,
        ...(unchanged ? {} : { editedText: sentText }),
        sentText,
      });
    } else {
      sendFeedback(activeImpression, "free_text", { sentText });
    }
    setDismissedRunKey(activeImpression.runKey);
  };

  return {
    visible: currentImpression !== null && currentImpression.options.length > 0,
    options: currentImpression?.options ?? [],
    impressionId: currentImpression?.impressionId ?? null,
    acceptOption,
    beginEditOption,
    beginTypeOwn,
    logCancelConfirm,
    dismiss,
    notifyFreeTextSend,
  };
}
