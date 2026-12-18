import type { MessageId, RunId } from "@t3tools/contracts";

import { registerReloadSnapshotParticipant } from "../../lib/reloadSnapshot";

export interface TimelineRunObservation {
  readonly threadKey: string | null;
  readonly hydrated: boolean;
  readonly runId: RunId | null;
}

export function observeTimelineRun(
  previous: TimelineRunObservation | null,
  input: TimelineRunObservation & {
    readonly queued: boolean;
    readonly messageId: MessageId | null;
  },
): { observation: TimelineRunObservation; anchorMessageId: MessageId | null } {
  const observation = {
    threadKey: input.threadKey,
    hydrated: input.hydrated,
    runId: input.queued ? null : input.runId,
  };
  if (previous?.threadKey !== input.threadKey || !previous.hydrated) {
    return { observation, anchorMessageId: null };
  }
  if (
    !input.hydrated ||
    input.runId === null ||
    input.queued ||
    previous.runId === input.runId ||
    input.messageId === null
  ) {
    return { observation: previous, anchorMessageId: null };
  }
  return { observation, anchorMessageId: input.messageId };
}
import type { RunAttemptId } from "@t3tools/contracts";

// Match the titlebar fade inset so draft promotion preserves the first row's position.
export const CHAT_TIMELINE_ANCHOR_OFFSET = 24;

export type TimelineScrollMode = "following-end" | "anchoring-new-turn" | "free-scrolling";

interface TimelineListMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}

function getRowBottom(state: TimelineListMeasurementState, index: number): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return top + Math.max(1, height);
}

/**
 * The list's own content length includes the composer inset spacer, so this
 * measures from the last row instead. Unknown row positions or an unmeasured
 * viewport counts as fitting.
 */
export function timelineContentOverflowsViewport(
  state: TimelineListMeasurementState | undefined,
  input: { readonly composerInset: number; readonly anchorOffset: number },
): boolean {
  if (!state || !state.data || state.data.length === 0) {
    return false;
  }
  const scrollLength = state.scrollLength;
  if (typeof scrollLength !== "number" || !Number.isFinite(scrollLength) || scrollLength <= 0) {
    return false;
  }
  const lastIndex = state.data.length - 1;
  // Overflow can use an unmeasured tail's lower bound.
  const lastTop = state.positionAtIndex(lastIndex);
  const lastBottom =
    getRowBottom(state, lastIndex) ??
    (typeof lastTop === "number" && Number.isFinite(lastTop) ? lastTop + 1 : null);
  if (lastBottom === null) {
    return false;
  }
  const visibleScrollLength = Math.max(0, scrollLength - input.composerInset - input.anchorOffset);
  return lastBottom > visibleScrollLength;
}

export interface RememberedTimelinePosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
  readonly atEnd: boolean;
  readonly disclosures?: {
    readonly runs: ReadonlySet<RunId>;
    readonly workGroups: ReadonlySet<string>;
    readonly attempts: ReadonlySet<RunAttemptId>;
    readonly workGroupState: {
      scrollPositions: Map<string, { readonly entryId: string; readonly offset: number }>;
      expandedEntries: Set<string>;
    };
  };
}

const rememberedTimelinePositions = new Map<string, RememberedTimelinePosition>();

export function readTimelinePosition(threadKey: string) {
  return rememberedTimelinePositions.get(threadKey);
}

export function rememberTimelinePosition(
  threadKey: string,
  position: RememberedTimelinePosition,
  liveFollowEnabled: boolean,
) {
  rememberedTimelinePositions.delete(threadKey);
  rememberedTimelinePositions.set(threadKey, {
    ...position,
    atEnd: liveFollowEnabled || position.atEnd,
  });
  if (rememberedTimelinePositions.size > 100) {
    const oldest = rememberedTimelinePositions.keys().next().value;
    if (oldest !== undefined) rememberedTimelinePositions.delete(oldest);
  }
}

type SerializedTimelinePosition = {
  readonly threadKey: string;
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
  readonly atEnd: boolean;
  readonly disclosures?: {
    readonly runs: ReadonlyArray<string>;
    readonly workGroups: ReadonlyArray<string>;
    readonly attempts: ReadonlyArray<string>;
    readonly workGroupState: {
      readonly scrollPositions: ReadonlyArray<
        readonly [string, { readonly entryId: string; readonly offset: number }]
      >;
      readonly expandedEntries: ReadonlyArray<string>;
    };
  };
};

registerReloadSnapshotParticipant<ReadonlyArray<SerializedTimelinePosition>>("timeline-positions", {
  capture: () => {
    if (rememberedTimelinePositions.size === 0) return undefined;
    return [...rememberedTimelinePositions.entries()].slice(-10).map(([threadKey, position]) => ({
      threadKey,
      rowId: position.rowId,
      offsetWithinRow: position.offsetWithinRow,
      scrollOffset: position.scrollOffset,
      atEnd: position.atEnd,
      ...(position.disclosures
        ? {
            disclosures: {
              runs: [...position.disclosures.runs],
              workGroups: [...position.disclosures.workGroups],
              attempts: [...position.disclosures.attempts],
              workGroupState: {
                scrollPositions: [...position.disclosures.workGroupState.scrollPositions.entries()],
                expandedEntries: [...position.disclosures.workGroupState.expandedEntries],
              },
            },
          }
        : {}),
    }));
  },
  restore: (entries) => {
    if (!Array.isArray(entries)) return;
    rememberedTimelinePositions.clear();
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.threadKey !== "string" ||
        typeof entry.rowId !== "string" ||
        typeof entry.offsetWithinRow !== "number" ||
        typeof entry.scrollOffset !== "number" ||
        typeof entry.atEnd !== "boolean"
      ) {
        continue;
      }
      const disclosures = entry.disclosures;
      rememberedTimelinePositions.set(entry.threadKey, {
        rowId: entry.rowId,
        offsetWithinRow: entry.offsetWithinRow,
        scrollOffset: entry.scrollOffset,
        atEnd: entry.atEnd,
        ...(disclosures && typeof disclosures === "object"
          ? {
              disclosures: {
                runs: new Set(
                  Array.isArray(disclosures.runs)
                    ? disclosures.runs.filter(
                        (run: unknown): run is RunId => typeof run === "string",
                      )
                    : [],
                ),
                workGroups: new Set(
                  Array.isArray(disclosures.workGroups)
                    ? disclosures.workGroups.filter(
                        (group: unknown): group is string => typeof group === "string",
                      )
                    : [],
                ),
                attempts: new Set(
                  Array.isArray(disclosures.attempts)
                    ? disclosures.attempts.filter(
                        (attempt: unknown): attempt is RunAttemptId => typeof attempt === "string",
                      )
                    : [],
                ),
                workGroupState: {
                  scrollPositions: new Map(
                    Array.isArray(disclosures.workGroupState?.scrollPositions)
                      ? disclosures.workGroupState.scrollPositions.filter(
                          (
                            pair: unknown,
                          ): pair is readonly [string, { entryId: string; offset: number }] =>
                            Array.isArray(pair) &&
                            typeof pair[0] === "string" &&
                            pair[1] !== null &&
                            typeof pair[1] === "object" &&
                            typeof pair[1].entryId === "string" &&
                            typeof pair[1].offset === "number",
                        )
                      : [],
                  ),
                  expandedEntries: new Set(
                    Array.isArray(disclosures.workGroupState?.expandedEntries)
                      ? disclosures.workGroupState.expandedEntries.filter(
                          (id: unknown): id is string => typeof id === "string",
                        )
                      : [],
                  ),
                },
              },
            }
          : {}),
      });
    }
  },
});
