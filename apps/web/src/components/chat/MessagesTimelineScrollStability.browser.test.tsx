import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { type LegendListRef } from "@legendapp/list/react";
import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";
import { useTimelineFollow } from "./useTimelineFollow";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { MobileViewportChrome } from "../MobileViewportChrome";
import {
  clearRecordedScrollJumps,
  getRecordedScrollJumps,
  sampleScrollJumpRecorders,
} from "../../lib/scrollJumpFlightRecorder";
import type { TimelineEntry } from "../../session-logic";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-12-23T12:00:00.000Z";

function makeMessageEntry(
  index: number,
  text: string,
  role: "user" | "assistant" = index % 2 === 0 ? "user" : "assistant",
  runId: RunId | null = null,
): TimelineEntry {
  const id = `msg-${index}`;
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

function makeLongHqEntries(count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const isAssistant = index % 2 === 1;
    // Mix short prompts, long multi-paragraph replies, and code blocks so actual heights
    // diverge wildly (60px .. 550px) from LegendList's 90px estimatedItemSize.
    const repeats = isAssistant ? ((index % 5) + 1) * 3 : 1;
    const body = isAssistant
      ? Array.from(
          { length: repeats },
          (_, p) =>
            `Paragraph ${p + 1} of reply ${index}: verifying scroll stability when unmeasured history rows expand from estimated size to real layout height.`,
        ).join("\n\n")
      : `User prompt #${index}: check upward scroll stability in long HQ thread.`;
    return makeMessageEntry(index, body, isAssistant ? "assistant" : "user");
  });
}

function makeTouch(target: EventTarget, x: number, y: number, id = 1): Touch {
  return new Touch({
    identifier: id,
    target,
    clientX: x,
    clientY: y,
    pageX: x,
    pageY: y,
    screenX: x,
    screenY: y,
  });
}

function dispatchTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend",
  touches: Touch[],
  changedTouches: Touch[] = touches,
) {
  const event = new TouchEvent(type, {
    bubbles: true,
    cancelable: true,
    touches,
    targetTouches: touches,
    changedTouches,
  });
  target.dispatchEvent(event);
  return event;
}

interface HarnessHandle {
  appendStreamingChunk: (chunk: string) => void;
  appendNewStreamingMessage: (text: string) => void;
  mutateMessageText: (index: number, nextText: string) => void;
  setComposerInset: (nextInset: number) => void;
  setContainerHeight: (nextHeight: number) => void;
  focusComposer: () => void;
  openLightbox: () => void;
  getLiveFollow: () => boolean;
  getScrollNode: () => HTMLElement | null;
}

function InteractiveTimelineHarness({
  initialEntries,
  width,
  height,
  streaming = false,
  ref,
}: {
  readonly initialEntries: ReadonlyArray<TimelineEntry>;
  readonly width: number;
  readonly height: number;
  readonly streaming?: boolean;
  readonly ref: Ref<HarnessHandle>;
}) {
  const [entries, setEntries] = useState<ReadonlyArray<TimelineEntry>>(initialEntries);
  const [composerInset, setComposerInset] = useState(96);
  const [containerHeight, setContainerHeight] = useState(height);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: null, messageId: null });
  const legendListRef = useRef<LegendListRef | null>(null);
  const composerEditorRef = useRef<HTMLDivElement | null>(null);
  const [threadKey] = useState(
    () => `environment-local:hq-scroll-test-${Math.random().toString(36).slice(2)}`,
  );
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: composerInset,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: streaming ? RunId.make("run-live") : null,
    timelineEntries: entries,
    timelineAnchorMessageId: timelineAnchor.messageId,
    setTimelineAnchor,
  });

  useImperativeHandle(
    ref,
    () => ({
      appendStreamingChunk(chunk: string) {
        setEntries((prev) => {
          const last = prev.at(-1);
          if (!last || last.kind !== "message") return prev;
          const updated: TimelineEntry = {
            ...last,
            message: {
              ...last.message,
              text: `${last.message.text}\n\n${chunk}`,
              streaming: true,
            },
          };
          return [...prev.slice(0, -1), updated];
        });
      },
      appendNewStreamingMessage(text: string) {
        setEntries((prev) => [
          ...prev,
          makeMessageEntry(prev.length, text, "assistant", RunId.make("run-live")),
        ]);
      },
      mutateMessageText(index: number, nextText: string) {
        setEntries((prev) =>
          prev.map((entry, idx) =>
            idx === index && entry.kind === "message"
              ? { ...entry, message: { ...entry.message, text: nextText } }
              : entry,
          ),
        );
      },
      setComposerInset(nextInset: number) {
        setComposerInset(nextInset);
      },
      setContainerHeight(nextHeight: number) {
        setContainerHeight(nextHeight);
      },
      focusComposer() {
        composerEditorRef.current?.focus();
      },
      openLightbox() {
        setLightboxOpen(true);
      },
      getLiveFollow: () => follow.timelineLiveFollowEnabled,
      getScrollNode: () => legendListRef.current?.getScrollableNode() ?? null,
    }),
    [follow.timelineLiveFollowEnabled],
  );

  const canvas = document.createElement("canvas");
  canvas.width = 200;
  canvas.height = 140;
  const imgSrc = canvas.toDataURL("image/png");

  return (
    <div
      style={{
        width,
        height: containerHeight,
        display: "flex",
        flexDirection: "column",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <MessagesTimeline
          isWorking={streaming}
          runningRunId={streaming ? RunId.make("run-live") : null}
          listRef={legendListRef}
          timelineEntries={entries}
          latestRun={null}
          turnDiffSummaries={[]}
          runs={[]}
          routeThreadKey={threadKey}
          onOpenThread={() => {}}
          onForkFromRun={async () => {}}
          supportsConversationRollback={false}
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => setLightboxOpen(true)}
          activeThreadEnvironmentId={ENVIRONMENT_ID}
          markdownCwd={undefined}
          resolvedTheme="dark"
          timestampFormat="locale"
          workspaceRoot={undefined}
          anchorMessageId={timelineAnchor.messageId}
          onAnchorReady={follow.onTimelineAnchorReadyStable}
          onAnchorSizeChanged={follow.onTimelineAnchorSizeChangedStable}
          contentInsetEndAdjustment={composerInset}
          emptyPlaceholderInset={composerInset}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
          onFooterGrow={follow.onTimelineFooterGrowStable}
        />
      </div>
      <div
        data-chat-composer-overlay="true"
        style={{
          position: "absolute",
          insetInline: 0,
          bottom: 0,
          height: composerInset,
          zIndex: 20,
        }}
      >
        <div
          ref={composerEditorRef}
          contentEditable
          suppressContentEditableWarning
          data-testid="composer-editor"
          style={{ width: "100%", height: 48 }}
        />
      </div>
      {lightboxOpen ? (
        <ExpandedImageDialog
          preview={{
            images: [{ src: imgSrc, name: "screenshot.png", mimeType: "image/png" }],
            index: 0,
          }}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </div>
  );
}

describe("MessagesTimeline scroll stability (desktop, mobile web, PWA)", () => {
  it("desktop (1440x900): fast upward fling into 180 unmeasured rows keeps visible anchor stable and never hijacks back during streaming", async () => {
    await page.viewport(1440, 900);
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={makeLongHqEntries(180)}
        width={1200}
        height={840}
        streaming
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for long timeline initial layout at end");
      }
      return node;
    });
    expect(harnessRef.current!.getLiveFollow()).toBe(true);

    // 1. User wheels up once from the bottom while streaming is active: follow MUST release immediately.
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 120);
    scroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });

    // 2. Rapid upward fling > 1 viewport height (> 840px) into unmeasured history rows.
    const flingTarget = Math.max(0, scroller.scrollTop - 1800);
    scroller.scrollTop = flingTarget;
    scroller.dispatchEvent(new Event("scroll"));

    // Wait until a visible measured message row settles at the flung position.
    const pickVisibleRow = () => {
      const box = scroller.getBoundingClientRect();
      const rows = [...scroller.querySelectorAll<HTMLElement>("[data-timeline-row-id]")];
      return rows.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.height > 20 && rect.top >= box.top && rect.top < box.bottom - 40;
      });
    };
    const anchorEl = await vi.waitFor(() => {
      const found = pickVisibleRow();
      if (!found) throw new Error("waiting for visible anchor row");
      return found;
    });
    const anchorId = anchorEl.dataset.timelineRowId!;
    const anchorTopBefore =
      anchorEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

    // 3. Stream 6 new chunks at the bottom AND mutate a row strictly ABOVE the viewport
    //    (simulating async image load / late markdown layout shift above the reader).
    const anchorMatch = /entry-msg-(\d+)/.exec(anchorId);
    const anchorIndex = anchorMatch ? Number(anchorMatch[1]) : 100;
    const aboveIndex = Math.max(0, anchorIndex - 4);

    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        harnessRef.current!.appendStreamingChunk(
          `Live streamed chunk #${i} with extra lines.\n\nLine B.`,
        );
        if (i === 2) {
          harnessRef.current!.mutateMessageText(
            aboveIndex,
            "Expanded async image/content above the viewport!\n\n".repeat(12),
          );
        }
      });
    }

    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
      const anchorAfterEl = scroller.querySelector<HTMLElement>(
        `[data-timeline-row-id="${anchorId}"]`,
      );
      expect(anchorAfterEl).not.toBeNull();
      const anchorTopAfter =
        anchorAfterEl!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(Math.abs(anchorTopAfter - anchorTopBefore)).toBeLessThanOrEqual(3);
    });
  });

  it("desktop: tall already-measured row partially above top does not jump when its bottom grows", async () => {
    await page.viewport(1280, 800);
    const entries = makeLongHqEntries(40);
    entries[25] = makeMessageEntry(
      25,
      Array.from({ length: 14 }, (_, i) => `Tall paragraph ${i + 1} inside message 25.`).join(
        "\n\n",
      ),
      "assistant",
    );
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={entries}
        width={900}
        height={520}
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for timeline layout");
      }
      return node;
    });

    // Scroll up until message 25 is mounted and partially past the top edge of the viewport.
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      const target = scroller.querySelector<HTMLElement>('[data-timeline-row-id="entry-msg-25"]');
      if (!target) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 300);
        scroller.dispatchEvent(new Event("scroll"));
        throw new Error("scrolling to message 25");
      }
      const box = scroller.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.top - box.top > -40 || rect.top - box.top < -200) {
        scroller.scrollTop += rect.top - box.top + 120;
        scroller.dispatchEvent(new Event("scroll"));
        throw new Error("aligning message 25 partially past viewport top");
      }
    });

    const row25 = scroller.querySelector<HTMLElement>('[data-timeline-row-id="entry-msg-25"]')!;
    const heightBefore = row25.getBoundingClientRect().height;
    const topBefore = row25.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(topBefore).toBeLessThan(-20);

    // Grow the bottom of message 25 (e.g. an image or tool output loading at the end of the message).
    await act(async () => {
      harnessRef.current!.mutateMessageText(
        25,
        Array.from({ length: 24 }, (_, i) => `Tall paragraph ${i + 1} inside message 25.`).join(
          "\n\n",
        ),
      );
    });

    await vi.waitFor(() => {
      const row25After = scroller.querySelector<HTMLElement>(
        '[data-timeline-row-id="entry-msg-25"]',
      )!;
      expect(row25After.getBoundingClientRect().height).toBeGreaterThan(heightBefore + 100);
      const topAfter =
        row25After.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(Math.abs(topAfter - topBefore)).toBeLessThanOrEqual(3);
    });
  });

  it("mobile/PWA (390x844): short upward touch flick (<40px) immediately releases follow and prevents streaming hijack, and photo swipe-dismiss causes 0px scroll jump", async () => {
    await page.viewport(390, 844);
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <>
        <MobileViewportChrome />
        <InteractiveTimelineHarness
          ref={harnessRef}
          initialEntries={makeLongHqEntries(120)}
          width={390}
          height={844}
          streaming
        />
      </>,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for mobile timeline layout");
      }
      return node;
    });
    expect(harnessRef.current!.getLiveFollow()).toBe(true);

    // Simulate a short 20px upward touch flick (finger moves DOWN: clientY 500 -> 520),
    // which stays INSIDE the 40px end band before touchend!
    const contentEl = scroller.querySelector<HTMLElement>("[data-timeline-row-id]") ?? scroller;
    dispatchTouch(contentEl, "touchstart", [makeTouch(contentEl, 195, 500)]);
    dispatchTouch(contentEl, "touchmove", [makeTouch(contentEl, 195, 520)]);
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 20);
    scroller.dispatchEvent(new Event("scroll"));
    dispatchTouch(contentEl, "touchend", [], [makeTouch(contentEl, 195, 520)]);

    // Follow MUST ALREADY be released — never waiting to cross 40px!
    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });

    // Momentum coasting carries the scroll 600px upward while live streaming chunks arrive.
    const coastTarget = Math.max(0, scroller.scrollTop - 600);
    scroller.scrollTop = coastTarget;
    scroller.dispatchEvent(new Event("scroll"));

    await vi.waitFor(() => {
      expect(Math.abs(scroller.scrollTop - coastTarget)).toBeLessThanOrEqual(50);
    });
    const scrollBeforeStream = scroller.scrollTop;
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        harnessRef.current!.appendStreamingChunk(
          `Streaming reply chunk ${i} while phone reader scrolls up.`,
        );
      });
    }

    // Must NOT hijack back to bottom!
    expect(harnessRef.current!.getLiveFollow()).toBe(false);
    expect(Math.abs(scroller.scrollTop - scrollBeforeStream)).toBeLessThanOrEqual(4);

    // Opening a photo lightbox and swiping it down to dismiss must cause 0px timeline scroll jump.
    const scrollBeforeLightbox = scroller.scrollTop;
    await act(async () => {
      harnessRef.current!.openLightbox();
    });
    const dialog = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>('[role="dialog"]');
      if (!el) throw new Error("waiting for lightbox dialog");
      return el;
    });
    const surface = dialog.querySelector<HTMLElement>('[data-lightbox-surface="true"]') ?? dialog;
    dispatchTouch(surface, "touchstart", [makeTouch(surface, 195, 300)]);
    dispatchTouch(surface, "touchmove", [makeTouch(surface, 195, 440)]);
    dispatchTouch(surface, "touchend", [], [makeTouch(surface, 195, 440)]);
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(Math.abs(scroller.scrollTop - scrollBeforeLightbox)).toBeLessThanOrEqual(1);
  });

  it("desktop (1440x900): actively scrolling mid-generation with rapid streaming updates causes zero ~300px offset jumps and flight recorder logs 0 jumps", async () => {
    await page.viewport(1440, 900);
    clearRecordedScrollJumps();
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={makeLongHqEntries(180)}
        width={1200}
        height={840}
        streaming
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for long timeline initial layout at end");
      }
      return node;
    });

    // Sample initial baseline and clear any mount-time setup state.
    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();

    // User scrolls up from the bottom while streaming is actively generating chunks
    // AND new streaming turns arrive between wheel/scroll frames (before rAF coalescer flushes!).
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 120);
    scroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });

    // Step upward across 10 consecutive scroll ticks into unmeasured history rows,
    // interleaving live streaming chunk commits IMMEDIATELY after scrollTop changes
    // (before LegendList's rAF scroll coalescer flushes!).
    for (let step = 0; step < 10; step += 1) {
      scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -260, bubbles: true, cancelable: true }),
      );
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 260);
      scroller.dispatchEvent(new Event("scroll"));
      // Commit a live streaming data change synchronously before the next rAF!
      await act(async () => {
        if (step % 3 === 0) {
          harnessRef.current!.appendNewStreamingMessage(
            `Streaming tool/reply update #${step}\n\n`.repeat(5),
          );
        } else {
          harnessRef.current!.appendStreamingChunk(
            `Active generation chunk #${step}: testing mid-scroll streaming stability.`,
          );
        }
      });
      sampleScrollJumpRecorders();
    }

    // Wait for visible rows to settle, sample final frame, and verify zero jumps occurred!
    await vi.waitFor(() => {
      expect(scroller.querySelector("[data-timeline-row-id]")).not.toBeNull();
    });
    sampleScrollJumpRecorders();
    const jumps = getRecordedScrollJumps();
    expect(
      jumps,
      `Flight recorder caught unexpected streaming jumps:\n${jumps.map((j) => j.why).join("\n")}`,
    ).toEqual([]);
  });

  it("desktop (1440x900): tall message partially above viewport top does not jump ~300px when streaming dataChanged locks mvcpAnchorLock before a height change", async () => {
    await page.viewport(1440, 900);
    clearRecordedScrollJumps();
    const entries = makeLongHqEntries(40);
    entries[25] = makeMessageEntry(
      25,
      Array.from(
        { length: 14 },
        (_, i) => `Tall streaming-era paragraph ${i + 1} in message 25.`,
      ).join("\n\n"),
      "assistant",
    );
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={entries}
        width={900}
        height={520}
        streaming
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for timeline layout");
      }
      return node;
    });

    // Release follow and scroll up to message 25 so it is partially past the top edge
    // (top ~ -120px, bottom ~ +280px, while message 26 is firstFullyOnScreenIndex!).
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      const target = scroller.querySelector<HTMLElement>('[data-timeline-row-id="entry-msg-25"]');
      if (!target) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 600);
        scroller.dispatchEvent(new Event("scroll"));
        throw new Error("scrolling to message 25");
      }
      const box = scroller.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.top - box.top > -40 || rect.top - box.top < -200) {
        scroller.scrollTop += rect.top - box.top + 120;
        scroller.dispatchEvent(new Event("scroll"));
        throw new Error("aligning message 25 partially past viewport top");
      }
    });

    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();

    const row25 = scroller.querySelector<HTMLElement>('[data-timeline-row-id="entry-msg-25"]')!;
    const heightBefore = row25.getBoundingClientRect().height;
    const topBefore = row25.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const scrollBefore = scroller.scrollTop;

    // 1. User scrolls slightly up (clears readingViewportAnchor & mvcpAnchorLock),
    //    then BEFORE rAF settles, a live streaming chunk arrives at the bottom (dataChanged = true),
    //    AND message 25 grows by ~320px!
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -20, bubbles: true, cancelable: true }),
    );
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 20);
    scroller.dispatchEvent(new Event("scroll"));

    await act(async () => {
      harnessRef.current!.appendStreamingChunk("Live streaming delta while user is scrolling!");
    });
    // Now row 25 (partially above top) grows by ~320px while mvcpAnchorLock is active!
    await act(async () => {
      harnessRef.current!.mutateMessageText(
        25,
        Array.from(
          { length: 28 },
          (_, i) => `Tall streaming-era paragraph ${i + 1} in message 25.`,
        ).join("\n\n"),
      );
    });

    await vi.waitFor(() => {
      const row25After = scroller.querySelector<HTMLElement>(
        '[data-timeline-row-id="entry-msg-25"]',
      )!;
      expect(row25After.getBoundingClientRect().height).toBeGreaterThan(heightBefore + 100);
      const topAfter =
        row25After.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      // User scrolled -20px, so row25 top should move +20px (down on screen), NOT jump -300px!
      expect(Math.abs(topAfter - (topBefore + 20))).toBeLessThanOrEqual(8);
      expect(Math.abs(scroller.scrollTop - (scrollBefore - 20))).toBeLessThanOrEqual(8);
    });
    sampleScrollJumpRecorders();
    const jumps = getRecordedScrollJumps();
    expect(
      jumps,
      `Flight recorder caught ~300px streaming offset jump:\n${jumps.map((j) => j.why).join("\n")}`,
    ).toEqual([]);
  });

  it("desktop (1440x900): scrolling up into unmeasured history while streaming chunks commit before rAF flush never produces a ~300px mvcpAnchorLock jump", async () => {
    await page.viewport(1440, 900);
    clearRecordedScrollJumps();
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={makeLongHqEntries(160)}
        width={1200}
        height={840}
        streaming
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for long timeline layout");
      }
      return node;
    });

    // Release follow and jump into the middle of unmeasured history (~45% down).
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    scroller.scrollTop = Math.floor(scroller.scrollHeight * 0.45);
    scroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });
    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();

    // Now simulate rapid upward scrolling into unmeasured rows ABOVE the current viewport
    // while streaming chunks commit synchronously between scroll events (before rAF coalescer flushes!).
    for (let step = 0; step < 8; step += 1) {
      scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -320, bubbles: true, cancelable: true }),
      );
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 320);
      scroller.dispatchEvent(new Event("scroll"));
      // Commit streaming update synchronously before LegendList's rAF scroll coalescer runs!
      await act(async () => {
        harnessRef.current!.appendStreamingChunk(
          `Rapid mid-scroll streaming chunk #${step}: triggers dataChanged before scroll coalescer.`,
        );
      });
    }

    await vi.waitFor(() => {
      expect(scroller.querySelector("[data-timeline-row-id]")).not.toBeNull();
    });
    sampleScrollJumpRecorders();
    const jumps = getRecordedScrollJumps();
    expect(
      jumps,
      `Flight recorder caught mid-scroll streaming jump:\n${jumps.map((j) => j.why).join("\n")}`,
    ).toEqual([]);
  });

  it("mobile/PWA (390x844) & desktop: tapping composer and shrinking visualViewport for soft keyboard while scrolled up never teleports upward", async () => {
    await page.viewport(390, 844);
    clearRecordedScrollJumps();
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <>
        <MobileViewportChrome />
        <InteractiveTimelineHarness
          ref={harnessRef}
          initialEntries={makeLongHqEntries(160)}
          width={390}
          height={844}
          streaming
        />
      </>,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for mobile timeline layout");
      }
      return node;
    });

    // Scroll up ~320px from the bottom so the user is scrolled up a little bit (followMode = false).
    const contentEl = scroller.querySelector<HTMLElement>("[data-timeline-row-id]") ?? scroller;
    dispatchTouch(contentEl, "touchstart", [makeTouch(contentEl, 195, 420)]);
    dispatchTouch(contentEl, "touchmove", [makeTouch(contentEl, 195, 740)]);
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 320);
    scroller.dispatchEvent(new Event("scroll"));
    dispatchTouch(contentEl, "touchend", [], [makeTouch(contentEl, 195, 740)]);

    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });
    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();

    const boxBefore = scroller.getBoundingClientRect();
    const visibleRows = [...scroller.querySelectorAll<HTMLElement>("[data-timeline-row-id]")]
      .map((el) => ({ el, rect: el.getBoundingClientRect() }))
      .filter(
        ({ rect }) =>
          rect.height > 20 && rect.bottom > boxBefore.top + 16 && rect.top < boxBefore.bottom - 16,
      )
      .sort((a, b) => a.rect.top - b.rect.top);
    const anchorEl = visibleRows[0]?.el;
    if (!anchorEl) {
      throw new Error("expected a visible anchor row before composer focus");
    }
    const anchorId = anchorEl.dataset.timelineRowId!;
    const anchorTopBefore = anchorEl.getBoundingClientRect().top - boxBefore.top;
    const scrollTopBefore = scroller.scrollTop;

    // Focus the composer AND simulate iOS soft keyboard shrinking viewport height 844 -> 490
    // and composer overlay growing 96 -> 160 while a streaming chunk arrives.
    await act(async () => {
      harnessRef.current!.focusComposer();
      harnessRef.current!.setContainerHeight(490);
      harnessRef.current!.setComposerInset(160);
      harnessRef.current!.appendStreamingChunk("Live chunk during keyboard open.");
    });

    await vi.waitFor(() => {
      expect(scroller.clientHeight).toBeLessThanOrEqual(500);
      const anchorAfterEl = scroller.querySelector<HTMLElement>(
        `[data-timeline-row-id="${anchorId}"]`,
      );
      expect(anchorAfterEl).not.toBeNull();
      const anchorTopAfter =
        anchorAfterEl!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      // Must NOT teleport upward into history!
      expect(Math.abs(scroller.scrollTop - scrollTopBefore)).toBeLessThanOrEqual(4);
      expect(Math.abs(anchorTopAfter - anchorTopBefore)).toBeLessThanOrEqual(4);
    });
    sampleScrollJumpRecorders();
    expect(getRecordedScrollJumps()).toEqual([]);

    // Desktop (1440x900) composer focus + inset growth while scrolled up during generation must also record 0 jumps.
    await page.viewport(1440, 900);
    await act(async () => {
      harnessRef.current!.setContainerHeight(840);
      harnessRef.current!.setComposerInset(96);
    });
    await vi.waitFor(() => {
      expect(scroller.clientHeight).toBeGreaterThanOrEqual(800);
    });
    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();
    const desktopScrollBefore = scroller.scrollTop;
    await act(async () => {
      harnessRef.current!.focusComposer();
      harnessRef.current!.setComposerInset(184);
      harnessRef.current!.appendStreamingChunk("Streaming chunk during desktop composer resize.");
    });
    sampleScrollJumpRecorders();
    expect(Math.abs(scroller.scrollTop - desktopScrollBefore)).toBeLessThanOrEqual(4);
    expect(getRecordedScrollJumps()).toEqual([]);
  });

  it("Scroll Jump Flight Recorder catches unexpected jumps with exact before/after, anchor, composer-focus cause, and why summary", async () => {
    await page.viewport(1280, 800);
    clearRecordedScrollJumps();
    const harnessRef = { current: null as HarnessHandle | null };
    await using _screen = await render(
      <InteractiveTimelineHarness
        ref={harnessRef}
        initialEntries={makeLongHqEntries(60)}
        width={1000}
        height={720}
        streaming
      />,
    );

    const scroller = await vi.waitFor(() => {
      const node = harnessRef.current?.getScrollNode();
      if (!node || node.scrollHeight <= node.clientHeight + 500 || node.scrollTop <= 0) {
        throw new Error("waiting for timeline layout");
      }
      return node;
    });

    // Scroll up into history so followMode is false, then settle baseline.
    scroller.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 600);
    scroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(harnessRef.current!.getLiveFollow()).toBe(false);
    });
    sampleScrollJumpRecorders();
    clearRecordedScrollJumps();

    // Simulate a rogue unexpected jump right after composer focus (no user scroll input!).
    await act(async () => {
      harnessRef.current!.focusComposer();
      scroller.scrollTo({ top: Math.max(0, scroller.scrollTop - 320), behavior: "instant" });
      scroller.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      sampleScrollJumpRecorders();
      expect(getRecordedScrollJumps().length).toBeGreaterThanOrEqual(1);
    });

    const jumps = getRecordedScrollJumps();
    const jump = jumps[0]!;
    expect(jump.state.followMode).toBe(false);
    expect(jump.state.isGenerating).toBe(true);
    expect(Math.abs(jump.scrollDeltaPx)).toBeGreaterThanOrEqual(280);
    expect(jump.anchor.id).not.toBeNull();
    expect(jump.recentCauses.some((c) => c.kind === "composer-focus")).toBe(true);
    expect(jump.why).toContain("composer-focus");
  });
});
