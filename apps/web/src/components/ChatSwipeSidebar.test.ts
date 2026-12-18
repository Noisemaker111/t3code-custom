import { describe, expect, it } from "vite-plus/test";

import { isSidebarCloseSwipe, isSidebarSwipe, openEdgeZoneWidth } from "./ChatSwipeSidebar";

describe("isSidebarSwipe", () => {
  it("opens on a leftward swipe anywhere in the chat", () => {
    expect(isSidebarSwipe(-80, 0, 400)).toBe(true);
    expect(isSidebarSwipe(-160, 20, 400)).toBe(true);
  });

  it("ignores a leftward swipe that falls short", () => {
    expect(isSidebarSwipe(-79, 0, 400)).toBe(false);
  });

  it("ignores a diagonal swipe that leans vertical", () => {
    expect(isSidebarSwipe(-80, 50, 400)).toBe(false);
    expect(isSidebarSwipe(-20, -200, 400)).toBe(false);
  });

  it("opens on a rightward swipe that starts at the left edge", () => {
    expect(isSidebarSwipe(80, 0, 0)).toBe(true);
    expect(isSidebarSwipe(120, 10, 28)).toBe(true);
  });

  it("opens on a rightward swipe that starts well inside the left portion of a phone chat", () => {
    // A 390px phone chat allows rightward starts up to 55% of its width (214px),
    // far beyond the old 28px edge strip.
    expect(isSidebarSwipe(120, 0, 180, 390)).toBe(true);
    expect(isSidebarSwipe(120, 0, 210, 390)).toBe(true);
  });

  it("ignores a rightward swipe that starts past the left portion on a phone chat", () => {
    expect(isSidebarSwipe(160, 0, 260, 390)).toBe(false);
    expect(isSidebarSwipe(160, 0, 200)).toBe(false);
  });

  it("widens the rightward start zone with the chat width, clamped for thumbs and wide windows", () => {
    expect(openEdgeZoneWidth(390)).toBeCloseTo(214.5);
    expect(openEdgeZoneWidth(200)).toBe(180);
    expect(openEdgeZoneWidth(1200)).toBe(360);
  });
});

describe("isSidebarCloseSwipe", () => {
  it("closes on a leftward swipe far enough along X", () => {
    expect(isSidebarCloseSwipe(-80, 0)).toBe(true);
    expect(isSidebarCloseSwipe(-160, 20)).toBe(true);
  });

  it("ignores a leftward swipe that falls short or leans vertical", () => {
    expect(isSidebarCloseSwipe(-79, 0)).toBe(false);
    expect(isSidebarCloseSwipe(-80, 50)).toBe(false);
  });

  it("never closes on a rightward swipe", () => {
    expect(isSidebarCloseSwipe(120, 0)).toBe(false);
  });
});
