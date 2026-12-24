import { describe, expect, it } from "vite-plus/test";

import { isSidebarCloseSwipe, isSidebarSwipe, openEdgeZoneWidth } from "./ChatSwipeSidebar";

describe("isSidebarSwipe", () => {
  it("never opens the left sidebar backwards on a leftward swipe", () => {
    expect(isSidebarSwipe(-80, 0, 400, 400)).toBe(false);
    expect(isSidebarSwipe(-160, 20, 200, 400)).toBe(false);
  });

  it("ignores a rightward swipe that falls short", () => {
    expect(isSidebarSwipe(79, 0, 80, 390)).toBe(false);
  });

  it("ignores a diagonal swipe that leans vertical", () => {
    expect(isSidebarSwipe(80, 50, 80, 390)).toBe(false);
    expect(isSidebarSwipe(20, -200, 80, 390)).toBe(false);
  });

  it("respects the OS left-edge back dead zone when supplied", () => {
    expect(isSidebarSwipe(120, 0, 10, 390, 24)).toBe(false);
    expect(isSidebarSwipe(120, 0, 24, 390, 24)).toBe(true);
  });

  it("opens on a rightward swipe that starts in the left-to-center zone of a phone chat", () => {
    expect(isSidebarSwipe(120, 0, 28, 390)).toBe(true);
    expect(isSidebarSwipe(120, 0, 180, 390)).toBe(true);
    expect(isSidebarSwipe(120, 0, 230, 390)).toBe(true);
  });

  it("ignores a rightward swipe that starts past the left-to-center zone on a phone chat", () => {
    expect(isSidebarSwipe(160, 0, 260, 390)).toBe(false);
    expect(isSidebarSwipe(160, 0, 340, 390)).toBe(false);
  });

  it("widens the rightward start zone with the chat width, clamped for thumbs and wide windows", () => {
    expect(openEdgeZoneWidth(390)).toBeCloseTo(234);
    expect(openEdgeZoneWidth(200)).toBe(200);
    expect(openEdgeZoneWidth(1200)).toBe(380);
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
