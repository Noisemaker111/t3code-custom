import { page } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { ChatSwipeSidebar } from "./ChatSwipeSidebar";
import { Sidebar, SidebarProvider, SidebarTrigger } from "./ui/sidebar";

function touchEvent(type: string, clientX: number, clientY: number) {
  return new PointerEvent(type, {
    pointerId: 7,
    pointerType: "touch",
    clientX,
    clientY,
    bubbles: true,
    composed: true,
  });
}

function touchSwipe(target: Element, fromX: number, toX: number, fromY = 200, toY = 200) {
  target.dispatchEvent(touchEvent("pointerdown", fromX, fromY));
  target.dispatchEvent(touchEvent("pointermove", toX, toY));
  target.dispatchEvent(touchEvent("pointerup", toX, toY));
}

function touchDrag(target: Element, points: ReadonlyArray<readonly [number, number]>) {
  const [first] = points;
  target.dispatchEvent(touchEvent("pointerdown", first![0], first![1]));
  for (const [clientX, clientY] of points.slice(1, -1)) {
    target.dispatchEvent(touchEvent("pointermove", clientX, clientY));
  }
  const last = points.at(-1)!;
  target.dispatchEvent(touchEvent("pointerup", last[0], last[1]));
}

async function renderChat() {
  await page.viewport(390, 844);
  const screen = await render(
    <SidebarProvider storageKey="chat-swipe-sidebar-test">
      <SidebarTrigger />
      <Sidebar side="left" collapsible="offcanvas" aria-label="Threads">
        <div>Thread list</div>
      </Sidebar>
      <ChatSwipeSidebar />
      <main>
        <div data-chat-surface="">Chat</div>
      </main>
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  // The app layout marks its sidebar root this way; the sheet root does not carry it.
  screen.container.appendChild(document.createElement("nav")).setAttribute("data-app-sidebar", "");
  return screen;
}

describe("ChatSwipeSidebar", () => {
  it("a leftward touch swipe in the chat opens the mobile sidebar", async () => {
    await using screen = await renderChat();
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");

    touchSwipe(screen.getByText("Chat").element(), 300, 180);

    // The opened sheet makes the background (including the trigger) inert, so
    // assert on the sheet content becoming visible instead of the trigger.
    await expect.element(screen.getByText("Thread list")).toBeVisible();
  });

  it("a rightward swipe starting well inside the chat opens the mobile sidebar", async () => {
    await using screen = await renderChat();

    // 150px from the left edge of a 390px-wide chat: far past the old 28px edge strip.
    touchSwipe(screen.getByText("Chat").element(), 150, 280);

    await expect.element(screen.getByText("Thread list")).toBeVisible();
  });

  it("dragging right past the trigger and back before releasing keeps the sidebar closed", async () => {
    await using screen = await renderChat();
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");

    touchDrag(screen.getByText("Chat").element(), [
      [120, 200],
      [260, 200],
      [150, 200],
    ]);

    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  });

  it("releasing a rightward drag short of the trigger keeps the sidebar closed", async () => {
    await using screen = await renderChat();
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");

    touchDrag(screen.getByText("Chat").element(), [
      [120, 200],
      [160, 200],
    ]);

    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  });

  it("a leftward touch swipe on the backdrop closes the mobile sidebar", async () => {
    await using screen = await renderChat();
    touchSwipe(screen.getByText("Chat").element(), 150, 280);
    await expect.element(screen.getByText("Thread list")).toBeVisible();

    const backdrop = document.querySelector('[data-slot="sheet-backdrop"]');
    expect(backdrop).not.toBeNull();
    touchSwipe(backdrop!, 340, 200);

    await expect.element(screen.getByText("Thread list")).not.toBeVisible();
  });

  it("a vertical touch scroll keeps the sidebar closed", async () => {
    await using screen = await renderChat();
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");

    touchSwipe(screen.getByText("Chat").element(), 300, 290, 300, 120);

    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  });

  it("a mouse drag keeps the sidebar closed", async () => {
    await using screen = await renderChat();
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    const chat = screen.getByText("Chat").element();
    for (const [type, clientX] of [
      ["pointerdown", 300],
      ["pointermove", 180],
      ["pointerup", 180],
    ] as const) {
      chat.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 7,
          pointerType: "mouse",
          clientX,
          clientY: 200,
          bubbles: true,
          composed: true,
        }),
      );
    }

    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the sidebar open when pointercancel fires after crossing the trigger distance", async () => {
    await using screen = await renderChat();
    const chat = screen.getByText("Chat").element();

    chat.dispatchEvent(touchEvent("pointerdown", 120, 200));
    chat.dispatchEvent(touchEvent("pointermove", 240, 200));
    chat.dispatchEvent(touchEvent("pointercancel", 0, 0));

    await expect.element(screen.getByText("Thread list")).toBeVisible();
  });
});
