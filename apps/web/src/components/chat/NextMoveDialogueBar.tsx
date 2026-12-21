import { T, useGT } from "gt-react";
import { CornerDownLeftIcon, KeyboardIcon, PencilIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import type { NextMoveKind, NextMoveOption } from "./NextMoveApi";

const KIND_STYLE: Record<NextMoveKind, string> = {
  CORRECTION: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  VERIFICATION: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  CONTINUITY: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  RISK: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300",
};

function NextMoveKindTag(props: { readonly kind: NextMoveKind }) {
  const label = {
    CORRECTION: <T>Correct</T>,
    VERIFICATION: <T>Verify</T>,
    CONTINUITY: <T>Continue</T>,
    RISK: <T>Hard question</T>,
  }[props.kind];
  return (
    <span
      data-testid="next-move-kind"
      data-kind={props.kind}
      className={cn(
        "mb-0.5 inline-flex w-fit rounded border px-1 py-px text-3xs font-medium uppercase tracking-wide",
        KIND_STYLE[props.kind],
      )}
    >
      {label}
    </span>
  );
}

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
  readonly onAccept: (option: NextMoveOption) => void;
  readonly onEdit?: (option: NextMoveOption) => void;
  readonly onCancelConfirm: (option: NextMoveOption) => void;
  readonly onDismiss: () => void;
  readonly onTypeOwn: () => void;
  readonly confirmDebounceMs?: number;
  readonly now?: () => number;
}) {
  const gt = useGT();
  const debounceMs = props.confirmDebounceMs ?? NEXT_MOVE_CONFIRM_DEBOUNCE_MS;
  const readNow = props.now ?? Date.now;

  const containerRef = useRef<HTMLElement | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const effectiveArmedId =
    armedId !== null && props.options.some((opt) => opt.id === armedId) ? armedId : null;
  const armedAtRef = useRef<number>(0);

  const propsRef = useRef(props);
  const armedIdRef = useRef<string | null>(effectiveArmedId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest props and armed slot into refs for document-level hotkey and outside-click handlers
  useEffect(() => {
    propsRef.current = props;
    armedIdRef.current = effectiveArmedId;
  });

  const findOptionById = (id: string | null) =>
    id === null ? undefined : propsRef.current.options.find((opt) => opt.id === id);

  const cancelArmed = (reportCancel: boolean) => {
    const currentId = armedIdRef.current;
    if (currentId === null) return;
    const option = findOptionById(currentId);
    armedIdRef.current = null;
    armedAtRef.current = 0;
    setArmedId(null);
    if (reportCancel && option) {
      propsRef.current.onCancelConfirm(option);
    }
  };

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

  if (props.options.length === 0) return null;

  const handleSlotClick = (option: NextMoveOption) => {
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

  const armedOption =
    effectiveArmedId !== null
      ? (props.options.find((opt) => opt.id === effectiveArmedId) ?? null)
      : null;

  return (
    <section
      ref={containerRef}
      aria-label={gt`Next move options`}
      data-testid="next-move-dialogue-bar"
      className="mb-2 rounded-xl border border-border/80 bg-card/90 p-2.5 shadow-xs backdrop-blur-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
        <span className="text-2xs font-medium text-muted-foreground">
          {armedOption !== null ? (
            <T>Click again to send, or press Esc to cancel</T>
          ) : (
            <T>Next move</T>
          )}
        </span>
        <div className="flex items-center gap-1">
          {armedOption !== null && props.onEdit ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              data-testid="next-move-edit-armed"
              onClick={() => {
                armedIdRef.current = null;
                armedAtRef.current = 0;
                setArmedId(null);
                props.onEdit?.(armedOption);
              }}
            >
              <PencilIcon className="size-3" />
              <span>
                <T>Edit</T>
              </span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            onClick={() => {
              armedIdRef.current = null;
              armedAtRef.current = 0;
              setArmedId(null);
              props.onTypeOwn();
            }}
          >
            <KeyboardIcon className="size-3" />
            <span>
              <T>Type your own</T>
            </span>
          </Button>
          <button
            type="button"
            onClick={() => {
              cancelArmed(false);
              props.onDismiss();
            }}
            aria-label={gt`Dismiss next move options`}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Strictly preserve Ettin's received array order — no rank, percentage, or confidence badges. */}
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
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
              onClick={() => handleSlotClick(option)}
              className={cn(
                "group flex min-w-0 items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isArmed
                  ? "border-primary bg-primary/10 text-foreground ring-1 ring-inset ring-primary/45"
                  : "border-border/75 bg-background/80 text-foreground hover:border-primary/45 hover:bg-accent/50",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border text-3xs font-medium",
                  isArmed
                    ? "border-primary/60 bg-primary text-primary-foreground"
                    : "border-border bg-muted/60 text-muted-foreground",
                )}
              >
                {index + 1}
              </span>
              <span className="flex min-w-0 flex-1 flex-col break-words leading-snug">
                {option.kind ? <NextMoveKindTag kind={option.kind} /> : null}
                <span>{option.text}</span>
              </span>
              {isArmed ? (
                <CornerDownLeftIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}
