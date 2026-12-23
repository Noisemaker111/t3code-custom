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
  mutateMessageText: (index: number, nextText: string) => void;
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
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: null, messageId: null });
  const legendListRef = useRef<LegendListRef | null>(null);
  const [threadKey] = useState(
    () => `environment-local:hq-scroll-test-${Math.random().toString(36).slice(2)}`,
  );
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: 96,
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
      mutateMessageText(index: number, nextText: string) {
        setEntries((prev) =>
          prev.map((entry, idx) =>
            idx === index && entry.kind === "message"
              ? { ...entry, message: { ...entry.message, text: nextText } }
              : entry,
          ),
        );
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
    <div style={{ width, height, display: "flex", flexDirection: "column", position: "relative" }}>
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
        contentInsetEndAdjustment={96}
        emptyPlaceholderInset={96}
        liveFollowEnabled={follow.timelineLiveFollowEnabled}
        onIsAtEndChange={follow.onIsAtEndChangeStable}
        onViewportAttach={follow.attachTimelineViewport}
        onFooterGrow={follow.onTimelineFooterGrowStable}
      />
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
});
