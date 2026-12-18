import { page } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { ChatSwipeSidebar } from "./ChatSwipeSidebar";
import { Sidebar, SidebarProvider, SidebarTrigger } from "./ui/sidebar";

function touchSwipe(target: Element, fromX: number, toX: number, fromY = 200, toY = 200) {
  for (const [type, clientX, clientY] of [
    ["pointerdown", fromX, fromY],
    ["pointermove", toX, toY],
    ["pointerup", toX, toY],
  ] as const) {
    target.dispatchEvent(
      new PointerEvent(type, {
        pointerId: 7,
        pointerType: "touch",
        clientX,
        clientY,
        bubbles: true,
        composed: true,
      }),
    );
  }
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
});
