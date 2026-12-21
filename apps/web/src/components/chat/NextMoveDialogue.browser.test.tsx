import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { NextMoveDialogueBar } from "./NextMoveDialogueBar";
import type { NextMoveOption } from "./NextMoveApi";

const SHUFFLED_OPTIONS: ReadonlyArray<NextMoveOption> = [
  { id: "opt-c", slot: 0, text: "Check the logs before touching anything else" },
  { id: "opt-a", slot: 1, text: "Run the targeted unit tests" },
  { id: "opt-d", slot: 2, text: "Commit the changes locally" },
  { id: "opt-b", slot: 3, text: "Leave it as is for now" },
];

describe("NextMoveDialogueBar", () => {
  it("renders blind shuffled order with two-click 350ms confirm debounce and Esc cancel", async () => {
    let clock = 1000;
    const onAccept = vi.fn();
    const onEdit = vi.fn();
    const onCancelConfirm = vi.fn();
    const onDismiss = vi.fn();
    const onTypeOwn = vi.fn();

    await page.viewport(1280, 720);
    const screen = await render(
      <div className="p-4">
        <NextMoveDialogueBar
          options={SHUFFLED_OPTIONS}
          onAccept={onAccept}
          onEdit={onEdit}
          onCancelConfirm={onCancelConfirm}
          onDismiss={onDismiss}
          onTypeOwn={onTypeOwn}
          now={() => clock}
        />
        <button type="button">Outside area</button>
      </div>,
    );

    // Verify exact blind-shuffled array order with zero rank/percentage badges.
    const buttons = [0, 1, 2, 3].map((i) =>
      screen.getByTestId(`next-move-option-${i}`).element() as HTMLButtonElement,
    );
    expect(buttons.map((el) => el.textContent)).toEqual([
      "1Check the logs before touching anything else",
      "2Run the targeted unit tests",
      "3Commit the changes locally",
      "4Leave it as is for now",
    ]);
    expect(screen.getByTestId("next-move-dialogue-bar").element().textContent).not.toMatch(/%/);

    // First click arms slot 1 (does not send).
    buttons[1]!.click();
    await expect.element(screen.getByTestId("next-move-option-1")).toHaveAttribute(
      "data-armed",
      "true",
    );
    expect(onAccept).not.toHaveBeenCalled();

    // Second click within 350 ms is ignored.
    clock += 200;
    buttons[1]!.click();
    expect(onAccept).not.toHaveBeenCalled();

    // Second click after >= 350 ms accepts and sends.
    clock += 200;
    buttons[1]!.click();
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith(SHUFFLED_OPTIONS[1]);

    // Arm slot 0, then cancel via Escape.
    buttons[0]!.click();
    await expect.element(screen.getByTestId("next-move-option-0")).toHaveAttribute(
      "data-armed",
      "true",
    );
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect.element(screen.getByTestId("next-move-option-0")).toHaveAttribute(
      "data-armed",
      "false",
    );
    expect(onCancelConfirm).toHaveBeenCalledWith(SHUFFLED_OPTIONS[0]);

    // Arm slot 2, then cancel via outside click.
    buttons[2]!.click();
    await expect.element(screen.getByTestId("next-move-option-2")).toHaveAttribute(
      "data-armed",
      "true",
    );
    screen.getByRole("button", { name: "Outside area" }).element().dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
    await expect.element(screen.getByTestId("next-move-option-2")).toHaveAttribute(
      "data-armed",
      "false",
    );
    expect(onCancelConfirm).toHaveBeenCalledWith(SHUFFLED_OPTIONS[2]);

    // Arm slot 1 and click Edit: calls onEdit without firing cancel_confirm or dismiss.
    const cancelCallsBeforeEdit = onCancelConfirm.mock.calls.length;
    buttons[1]!.click();
    await expect.element(screen.getByTestId("next-move-option-1")).toHaveAttribute(
      "data-armed",
      "true",
    );
    (screen.getByTestId("next-move-edit-armed").element() as HTMLButtonElement).click();
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(SHUFFLED_OPTIONS[1]);
    expect(onCancelConfirm).toHaveBeenCalledTimes(cancelCallsBeforeEdit);
    expect(onDismiss).not.toHaveBeenCalled();

    // Arm slot 3 and click Type your own: calls onTypeOwn without double-penalizing cancel_confirm or dismiss.
    buttons[3]!.click();
    await expect.element(screen.getByTestId("next-move-option-3")).toHaveAttribute(
      "data-armed",
      "true",
    );
    (screen.getByRole("button", { name: "Type your own" }).element() as HTMLButtonElement).click();
    expect(onTypeOwn).toHaveBeenCalledTimes(1);
    expect(onCancelConfirm).toHaveBeenCalledTimes(cancelCallsBeforeEdit);
    expect(onDismiss).not.toHaveBeenCalled();

    if (import.meta.env.VITE_CAPTURE_NEXT_MOVE_SHOTS === "1") {
      const noTransitions = document.createElement("style");
      noTransitions.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }";
      document.head.appendChild(noTransitions);
      const finishAnimations = () => {
        for (const anim of document.getAnimations()) {
          anim.finish();
        }
      };
      try {
        await page.viewport(1280, 720);
        document.documentElement.classList.add("dark");
        finishAnimations();
        await page.screenshot({ path: "../../../../next-move-desktop-dark.png" });
        document.documentElement.classList.remove("dark");
        finishAnimations();
        await page.screenshot({ path: "../../../../next-move-desktop-light.png" });
        buttons[1]!.click();
        await expect.element(screen.getByTestId("next-move-option-1")).toHaveAttribute(
          "data-armed",
          "true",
        );
        document.documentElement.classList.add("dark");
        finishAnimations();
        await page.screenshot({ path: "../../../../next-move-desktop-dark-armed.png" });
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await page.viewport(390, 844);
        finishAnimations();
        await page.screenshot({ path: "../../../../next-move-phone-dark.png" });
        document.documentElement.classList.remove("dark");
        finishAnimations();
        await page.screenshot({ path: "../../../../next-move-phone-light.png" });
      } finally {
        noTransitions.remove();
      }
    }

    // Verify phone width (390px) has zero horizontal overflow.
    await page.viewport(390, 844);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth + 1,
    );
  });
});
