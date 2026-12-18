import { describe, expect, test } from "vite-plus/test";

import { createPageScrollController, getTimelinePageScrollKey } from "./pageScrollController";

describe("page scroll helpers", () => {
  test.each(["PageUp", "PageDown"] as const)("a newer scroll interrupts %s after keyup", (key) => {
    const container = {
      scrollTop: 500,
      clientHeight: 600,
      scrollHeight: 10000,
      getBoundingClientRect: () => ({ height: 600 }),
    };
    const frames: FrameRequestCallback[] = [];
    const controller = createPageScrollController({
      getContainer: () => container,
      getScrollPaddingBottomPx: () => 0,
      env: {
        now: () => 0,
        requestAnimationFrame: (frame) => frames.push(frame),
        cancelAnimationFrame: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        prefersReducedMotion: () => false,
      },
    });
    controller.handleKeyDown(key);
    controller.handleKeyUp(key);
    container.scrollTop = 4500;
    frames[0]!(500);
    expect(container.scrollTop).toBe(4500);
  });

  const composerPageScrollEvent = (
    overrides: Partial<Parameters<typeof getTimelinePageScrollKey>[0]> = {},
  ) => ({
    altKey: false,
    caretAtBoundary: false,
    clientHeight: 200,
    ctrlKey: false,
    defaultPrevented: false,
    isComposing: false,
    key: "PageDown",
    keyCode: 34,
    metaKey: false,
    scrollHeight: 200,
    scrollTop: 0,
    shiftKey: false,
    ...overrides,
  });

  test.each(["Home", "End"])("chains %s only at both the caret and scroll boundary", (key) => {
    expect(getTimelinePageScrollKey(composerPageScrollEvent({ key }))).toBeNull();
    const edge = { key, caretAtBoundary: true };
    expect(getTimelinePageScrollKey(composerPageScrollEvent(edge))).toBe(key);
    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({ ...edge, scrollHeight: 600, scrollTop: 200 }),
      ),
    ).toBeNull();
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ ...edge, shiftKey: true })),
    ).toBeNull();
  });

  test("leaves page keys to an overflowing composer until it reaches the boundary", () => {
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ scrollHeight: 600, scrollTop: 0 })),
    ).toBeNull();
    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({
          key: "PageUp",
          keyCode: 33,
          scrollHeight: 600,
          scrollTop: 400,
        }),
      ),
    ).toBeNull();

    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({
          key: "PageUp",
          keyCode: 33,
          scrollHeight: 600,
          scrollTop: 0,
        }),
      ),
    ).toBe("PageUp");
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ scrollHeight: 600, scrollTop: 400 })),
    ).toBe("PageDown");
  });
});
