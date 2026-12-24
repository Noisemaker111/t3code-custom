import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, CornerDownRightIcon, XIcon, ZapIcon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { registerReloadSnapshotParticipant } from "~/lib/reloadSnapshot";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { QuickAnswerCard } from "./ThreadCompanionApi";

let quickAskReplySnapshot: { readonly cardId: string; readonly draft: string } | null = null;

registerReloadSnapshotParticipant<{ readonly cardId: string; readonly draft: string }>(
  "quick-ask-reply",
  {
    capture: () => (quickAskReplySnapshot?.draft ? quickAskReplySnapshot : undefined),
    restore: (snapshot) => {
      if (snapshot && typeof snapshot.cardId === "string" && typeof snapshot.draft === "string") {
        quickAskReplySnapshot = snapshot;
      }
    },
  },
);

export function QuickAnswerCards(props: {
  readonly cards: ReadonlyArray<QuickAnswerCard>;
  readonly pendingQuestion: string | null;
  readonly quickAskArmed: boolean;
  readonly onToggleQuickAskArmed: () => void;
  readonly onFollowUp: (question: string, priorCardId: string) => void;
  readonly onPromote: (card: QuickAnswerCard) => void;
  readonly onDismiss: (cardId: string) => void;
  readonly trailing?: ReactNode;
}) {
  const gt = useGT();
  const [replyCardId, setReplyCardId] = useState<string | null>(
    () => quickAskReplySnapshot?.cardId ?? null,
  );
  const [replyDraft, setReplyDraft] = useState(() => quickAskReplySnapshot?.draft ?? "");

  const updateReplyDraft = (cardId: string | null, draft: string) => {
    setReplyCardId(cardId);
    setReplyDraft(draft);
    quickAskReplySnapshot = cardId && draft ? { cardId, draft } : null;
  };

  const submitFollowUp = (e: FormEvent, cardId: string) => {
    e.preventDefault();
    const q = replyDraft.trim();
    if (!q) return;
    updateReplyDraft(null, "");
    props.onFollowUp(q, cardId);
  };

  const hasCards = props.cards.length > 0 || props.pendingQuestion !== null;

  return (
    <div className="flex flex-col gap-2">
      {hasCards ? (
        <div className="flex flex-col gap-2 pointer-coarse:max-h-[30dvh] pointer-coarse:overflow-y-auto pointer-coarse:overscroll-contain">
          {props.cards.map((card) => {
            const isReplying = replyCardId === card.cardId;
            return (
              <section
                key={card.cardId}
                aria-label={gt`Quick answer`}
                className="rounded-xl border border-warning/35 bg-warning-surface px-3.5 py-2.5 text-sm shadow-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-warning-foreground">
                    <ZapIcon className="size-3.5 shrink-0 text-warning" />
                    <span className="truncate">
                      <T>Quick answer</T>
                    </span>
                    <span className="font-normal text-muted-foreground">· {card.model}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => props.onDismiss(card.cardId)}
                    aria-label={gt`Dismiss quick answer`}
                    className="rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  >
                    <XIcon className="size-3.5" />
                  </button>
                </div>

                <p className="mt-1.5 text-xs font-medium text-foreground/85">{card.question}</p>
                <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                  {card.answer}
                </p>

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      updateReplyDraft(isReplying ? null : card.cardId, "");
                    }}
                  >
                    <CornerDownRightIcon className="size-3.5" />
                    <span>
                      <T>Follow up</T>
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => props.onPromote(card)}
                  >
                    <ArrowUpRightIcon className="size-3.5" />
                    <span>
                      {card.promotedAt ? <T>Sent to main chat</T> : <T>Send to main chat</T>}
                    </span>
                  </Button>
                </div>

                {isReplying ? (
                  <form
                    onSubmit={(e) => submitFollowUp(e, card.cardId)}
                    className="mt-2 flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      value={replyDraft}
                      onChange={(e) => updateReplyDraft(card.cardId, e.target.value)}
                      placeholder={gt`Ask a quick follow-up...`}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-base sm:text-xs pointer-coarse:h-10 pointer-coarse:text-base text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-warning/60"
                    />
                    <Button type="submit" size="xs" variant="secondary">
                      <T>Ask</T>
                    </Button>
                  </form>
                ) : null}
              </section>
            );
          })}

          {props.pendingQuestion !== null ? (
            <div className="flex items-center gap-2 rounded-xl border border-warning/35 bg-warning-surface px-3.5 py-2.5 text-xs text-foreground/85">
              <span className="inline-flex shrink-0 text-warning">
                <Spinner size="sm" />
              </span>
              <span className="min-w-0 truncate">{gt`Checking "${props.pendingQuestion}"...`}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex items-end justify-between gap-2 px-0.5">
        <div className="mb-2 flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={props.onToggleQuickAskArmed}
            aria-pressed={props.quickAskArmed}
            className={
              props.quickAskArmed
                ? "inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-warning/60 bg-warning-surface px-2.5 py-1 text-xs font-medium text-warning-foreground transition-colors"
                : "inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-transparent px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-border/70 hover:bg-muted/50 hover:text-foreground"
            }
          >
            <ZapIcon className="size-3.5 shrink-0" />
            <span>
              {props.quickAskArmed ? <T>Quick ask on for next send</T> : <T>Quick ask</T>}
            </span>
          </button>
          {props.quickAskArmed ? (
            <span className="truncate text-xs text-muted-foreground">
              <T>Answered on the side without pausing the main thread</T>
            </span>
          ) : null}
        </div>
        {props.trailing ? <div className="ml-auto shrink-0">{props.trailing}</div> : null}
      </div>
    </div>
  );
}
