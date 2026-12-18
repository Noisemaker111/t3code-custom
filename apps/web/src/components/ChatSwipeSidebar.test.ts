import { describe, expect, it } from "vite-plus/test";

import { isSidebarSwipe } from "./ChatSwipeSidebar";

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

  it("ignores a rightward swipe that starts mid-chat", () => {
    expect(isSidebarSwipe(160, 0, 200)).toBe(false);
  });
});
