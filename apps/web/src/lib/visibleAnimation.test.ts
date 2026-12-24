// oxlint-disable effecttsgo/node-builtin-import -- inspects web source files on disk for GPU animation regressions.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { synchronizeElementAnimations } from "./visibleAnimation";

const WEB_SRC = NodePath.resolve(import.meta.dirname, "..");

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !/\.stories\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("visibleAnimation & GPU compositing guards", () => {
  it("synchronizes lockstep animation phases to startTime = 0 without touching other animations", () => {
    const synced = { animationName: "status-pulse", startTime: 1234 };
    const spinSynced = { animationName: "t3-subagent-robot-spin", startTime: 567 };
    const untouched = { animationName: "step-in", startTime: 890 };
    const fakeElement = {
      getAnimations: () => [synced, spinSynced, untouched],
    } as unknown as Element;

    synchronizeElementAnimations(fakeElement);

    expect(synced.startTime).toBe(0);
    expect(spinSynced.startTime).toBe(0);
    expect(untouched.startTime).toBe(890);
  });

  it("forbids unguarded raw 60fps Tailwind infinite animations in production web components", () => {
    const files = walkSourceFiles(WEB_SRC);
    const violations: string[] = [];
    // Matches standalone Tailwind animate-spin / animate-pulse / animate-ping / animate-bounce
    // (excludes stepped animate-status-pulse / animate-status-ping / visible-animate-spin).
    const rawInfinitePattern =
      /(?<![\w-])(?:motion-safe:)?animate-(?:spin|pulse|ping|bounce)(?![\w-])/;

    for (const file of files) {
      const text = NodeFS.readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (rawInfinitePattern.test(line)) {
          violations.push(`${NodePath.relative(WEB_SRC, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("keeps index.css infinite animations compositor-safe, stepped, and visibility-gated", () => {
    const css = NodeFS.readFileSync(NodePath.join(WEB_SRC, "index.css"), "utf8");

    // Non-composited background-position keyframes force main-thread repaints every step.
    const liveToolShineBlock = css.match(/@keyframes\s+live-tool-shine\s*\{[\s\S]*?\n\}/)?.[0];
    expect(liveToolShineBlock).toBeDefined();
    expect(liveToolShineBlock).not.toContain("background-position");

    // Subagent robot animations must be stepped, visibility-gated, and not permanently promoted.
    expect(css).toMatch(
      /\.t3-subagent-robot-head\[data-pose="running"\][\s\S]*?steps\(\d+\)\s+infinite/,
    );
    expect(css).toMatch(
      /\.t3-subagent-robot-head\[data-pose="running"\][\s\S]*?var\(--visible-animation-state,\s*paused\)/,
    );
    expect(css).toMatch(/\.t3-subagent-robot-buffer[\s\S]*?steps\(\d+,\s*end\)\s+infinite/);
    expect(css).toMatch(
      /\.t3-subagent-robot-buffer[\s\S]*?var\(--visible-animation-state,\s*paused\)/,
    );

    // visible-animate-spin must be stepped rather than 60fps linear.
    expect(css).toMatch(/@utility\s+visible-animate-spin[\s\S]*?steps\(\d+,\s*end\)\s+infinite/);
  });

  it("keeps hot sidebar, timeline, robot dock, and resting buttons free of GPU thrashers", () => {
    const robotSvg = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "chat", "SubagentRobotSvg.tsx"),
      "utf8",
    );
    expect(robotSvg).not.toContain("drop-shadow-");
    expect(robotSvg).toContain("observeVisibleAnimation");

    const button = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "ui", "button.tsx"),
      "utf8",
    );
    expect(button).not.toContain("will-change-[scale]");

    const threadDetailsControl = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "chat", "ThreadDetailsControl.tsx"),
      "utf8",
    );
    expect(threadDetailsControl).not.toContain("will-change-[scale]");

    const sidebar = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "ui", "sidebar.tsx"),
      "utf8",
    );
    const sidebarContentMatch = sidebar.match(/function SidebarContent[\s\S]*?\n\}/);
    expect(sidebarContentMatch?.[0]).toBeDefined();
    expect(sidebarContentMatch?.[0]).not.toMatch(/\bscrollFade\b/);

    const timeline = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "chat", "MessagesTimeline.tsx"),
      "utf8",
    );
    expect(timeline).not.toContain("topbar-scroll-fade");

    const statusIndicators = NodeFS.readFileSync(
      NodePath.join(WEB_SRC, "components", "ThreadStatusIndicators.tsx"),
      "utf8",
    );
    expect(statusIndicators).toContain("observeVisibleAnimation");
    expect(statusIndicators).toContain("visible-status-pulse");

    const pierreTheme = NodeFS.readFileSync(NodePath.join(WEB_SRC, "pierre-tree-theme.ts"), "utf8");
    expect(pierreTheme).toContain("steps(12, end) infinite");
  });
});
