import { isElectron } from "../env";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";

export type ScrollJumpPlatform = "desktop" | "mobile-web" | "pwa-standalone";

export type ScrollJumpCauseKind =
  | "legend-scroll-adjust"
  | "item-size"
  | "data-change"
  | "layout-resize"
  | "composer-focus"
  | "programmatic-scroll";

export type ScrollJumpUserInputKind = "wheel" | "touch" | "key" | "pointer" | "none";

export interface ScrollJumpCause {
  readonly tsMs: number;
  readonly agoMs?: number;
  readonly kind: ScrollJumpCauseKind;
  readonly detail: string;
  readonly deltaPx?: number;
  readonly itemKey?: string;
  readonly index?: number;
  readonly oldSize?: number;
  readonly newSize?: number;
  readonly aboveOrBelowViewport?: "above" | "in-view" | "below" | "unknown";
  readonly caller?: string;
  readonly source?: string;
  readonly anchorId?: string;
}

export interface ScrollJumpSnapshot {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly distanceFromBottom: number;
}

export interface ScrollJumpEvent {
  readonly timestamp: string;
  readonly threadId: string;
  readonly platform: ScrollJumpPlatform;
  readonly viewport: {
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly visualViewportHeight: number | null;
    readonly visualViewportScale: number | null;
    readonly visualViewportOffsetTop: number | null;
  };
  readonly before: ScrollJumpSnapshot;
  readonly after: ScrollJumpSnapshot;
  readonly scrollDeltaPx: number;
  readonly anchor: {
    readonly id: string | null;
    readonly index: number | null;
    readonly beforeTop: number | null;
    readonly afterTop: number | null;
    readonly anchorDeltaPx: number | null;
    readonly uncompensatedDocShiftPx: number | null;
  };
  readonly state: {
    readonly followMode: boolean;
    readonly isGenerating: boolean;
    readonly activeRunId: string | null;
    readonly lastUserInput: {
      readonly kind: ScrollJumpUserInputKind;
      readonly msAgo: number | null;
      readonly deltaPx: number;
    };
  };
  readonly recentCauses: ReadonlyArray<ScrollJumpCause>;
  readonly why: string;
}

export interface ScrollJumpRuntimeState {
  readonly threadId: string;
  readonly followMode: boolean;
  readonly isGenerating: boolean;
  readonly activeRunId: string | null;
  readonly suppressed: boolean;
}

export interface ScrollJumpFlightRecorderHandle {
  readonly updateState: (state: ScrollJumpRuntimeState) => void;
  readonly recordCause: (cause: Omit<ScrollJumpCause, "tsMs" | "agoMs">) => void;
  readonly markExpectedJump: (reason: string, durationMs?: number) => void;
  readonly flushNow: () => void;
  readonly dispose: () => void;
}

export const SCROLL_JUMPS_ENDPOINT_PATH = "/api/observability/v1/scroll-jumps";

const ANCHOR_JUMP_THRESHOLD_PX = 24;
const SCROLL_JUMP_THRESHOLD_PX = 40;
const CAUSE_WINDOW_MS = 500;
const MAX_RECENT_CAUSES = 12;
const ACTIVE_WHEEL_KEY_WINDOW_MS = 280;
const TOUCH_MOMENTUM_WINDOW_MS = 900;
const FLUSH_DEBOUNCE_MS = 400;
const MAX_BATCH_SIZE = 20;
const MAX_EVENTS_PER_MINUTE = 30;
const MAX_IN_MEMORY_EVENTS = 60;

type LegendScrollCausePayload = {
  readonly scrollElement?: HTMLElement | null;
  readonly kind?: ScrollJumpCauseKind;
  readonly source?: string;
  readonly detail?: string;
  readonly deltaPx?: number;
  readonly anchorId?: string;
};

type ScrollJumpSubscriber = (event: ScrollJumpEvent) => void;

const recordedEvents: ScrollJumpEvent[] = [];
const subscribers = new Set<ScrollJumpSubscriber>();
const activeRecorders = new Map<
  HTMLElement,
  (cause: Omit<ScrollJumpCause, "tsMs" | "agoMs">) => void
>();
const activeSamplers = new Set<() => void>();

export function sampleScrollJumpRecorders(): void {
  for (const runSample of activeSamplers) {
    runSample();
  }
}

let uploadQueue: ScrollJumpEvent[] = [];
let uploadTimer: number | null = null;
let minuteWindowStartMs = 0;
let minuteEventCount = 0;
let uploadDisabledForTests = false;
let pageHideInstalled = false;

export function getRecordedScrollJumps(): ReadonlyArray<ScrollJumpEvent> {
  return recordedEvents;
}

export function clearRecordedScrollJumps(): void {
  recordedEvents.length = 0;
  uploadQueue = [];
  minuteEventCount = 0;
  minuteWindowStartMs = 0;
}

export function subscribeScrollJumps(listener: ScrollJumpSubscriber): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function setScrollJumpUploadEnabled(enabled: boolean): void {
  uploadDisabledForTests = !enabled;
}

function detectPlatform(): ScrollJumpPlatform {
  if (isElectron) return "desktop";
  if (typeof window === "undefined") return "desktop";
  const standalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (standalone) return "pwa-standalone";
  if (window.innerWidth < 768 || window.matchMedia?.("(pointer: coarse)")?.matches) {
    return "mobile-web";
  }
  return "desktop";
}

function isSameOriginBrowserPrimary(): boolean {
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !window.location.origin.startsWith("http")
  ) {
    return false;
  }
  try {
    return new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
  } catch {
    return false;
  }
}

function isTestEnvironment(): boolean {
  return (
    uploadDisabledForTests ||
    (typeof import.meta !== "undefined" &&
      (import.meta as unknown as { env?: { MODE?: string; VITEST?: boolean } }).env?.MODE ===
        "test") ||
    typeof (globalThis as Record<string, unknown>).__vitest_worker__ !== "undefined"
  );
}

function flushUploadQueue(useBeacon = false): void {
  if (uploadTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(uploadTimer);
    uploadTimer = null;
  }
  if (uploadQueue.length === 0 || isTestEnvironment() || typeof window === "undefined") {
    uploadQueue = [];
    return;
  }
  const batch = uploadQueue.splice(0, MAX_BATCH_SIZE);
  let endpointUrl: string;
  try {
    endpointUrl = resolvePrimaryEnvironmentHttpUrl(SCROLL_JUMPS_ENDPOINT_PATH);
  } catch {
    return;
  }
  const payload = JSON.stringify({ events: batch });
  const sameOrigin = isSameOriginBrowserPrimary();

  if (
    useBeacon &&
    sameOrigin &&
    typeof navigator !== "undefined" &&
    typeof navigator.sendBeacon === "function"
  ) {
    try {
      const blob = new Blob([payload], { type: "application/json" });
      if (navigator.sendBeacon(endpointUrl, blob)) return;
    } catch {
      // Fall through to keepalive fetch.
    }
  }

  const send = async () => {
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (!sameOrigin) {
        const token = await readDesktopPrimaryBearerToken();
        if (token) headers.authorization = `Bearer ${token}`;
      }
      await fetch(endpointUrl, {
        method: "POST",
        headers,
        body: payload,
        credentials: sameOrigin ? "include" : "omit",
        keepalive: true,
      });
    } catch {
      // Never impact UI or spam console on transient network errors.
    }
  };
  void send();
}

function enqueueForUpload(event: ScrollJumpEvent): void {
  if (isTestEnvironment() || typeof window === "undefined") return;
  const now = Date.now();
  if (now - minuteWindowStartMs > 60_000) {
    minuteWindowStartMs = now;
    minuteEventCount = 0;
  }
  if (minuteEventCount >= MAX_EVENTS_PER_MINUTE) return;
  minuteEventCount += 1;

  uploadQueue.push(event);
  if (uploadQueue.length >= MAX_BATCH_SIZE) {
    flushUploadQueue(false);
    return;
  }
  if (uploadTimer === null) {
    uploadTimer = window.setTimeout(() => {
      uploadTimer = null;
      flushUploadQueue(false);
    }, FLUSH_DEBOUNCE_MS);
  }
}

function ensureGlobalHooks(): void {
  if (typeof window === "undefined") return;
  const win = window as unknown as Record<string, unknown>;
  if (!win.__t3ScrollJumpRecorder) {
    win.__t3ScrollJumpRecorder = {
      getEvents: getRecordedScrollJumps,
      clear: clearRecordedScrollJumps,
      flush: () => flushUploadQueue(false),
    };
  }
  if (!win.__t3ScrollJumpCauseHook) {
    win.__t3ScrollJumpCauseHook = (payload: LegendScrollCausePayload) => {
      const cause: Omit<ScrollJumpCause, "tsMs" | "agoMs"> = {
        kind: payload.kind ?? "legend-scroll-adjust",
        detail: payload.detail ?? `legend ${payload.source ?? "adjust"}`,
        ...(payload.deltaPx !== undefined
          ? { deltaPx: Math.round(payload.deltaPx * 10) / 10 }
          : {}),
        ...(payload.source !== undefined ? { source: payload.source } : {}),
        ...(payload.anchorId !== undefined ? { anchorId: payload.anchorId } : {}),
      };
      if (payload.scrollElement) {
        activeRecorders.get(payload.scrollElement)?.(cause);
        return;
      }
      for (const emit of activeRecorders.values()) emit(cause);
    };
  }
  if (!pageHideInstalled) {
    pageHideInstalled = true;
    window.addEventListener("pagehide", () => flushUploadQueue(true));
  }
}

function roundPx(value: number): number {
  return Math.round(value * 10) / 10;
}

function readSnapshot(scrollNode: HTMLElement): ScrollJumpSnapshot {
  const scrollTop = roundPx(scrollNode.scrollTop);
  const scrollHeight = roundPx(scrollNode.scrollHeight);
  const clientHeight = roundPx(scrollNode.clientHeight);
  const distanceFromBottom = roundPx(Math.max(0, scrollHeight - scrollTop - clientHeight));
  return { scrollTop, scrollHeight, clientHeight, distanceFromBottom };
}

function readViewportGeometry() {
  if (typeof window === "undefined") {
    return {
      innerWidth: 0,
      innerHeight: 0,
      visualViewportHeight: null,
      visualViewportScale: null,
      visualViewportOffsetTop: null,
    };
  }
  const vv = window.visualViewport;
  return {
    innerWidth: Math.round(window.innerWidth),
    innerHeight: Math.round(window.innerHeight),
    visualViewportHeight: vv ? roundPx(vv.height) : null,
    visualViewportScale: vv ? Math.round(vv.scale * 1000) / 1000 : null,
    visualViewportOffsetTop: vv ? roundPx(vv.offsetTop) : null,
  };
}

interface AnchorSample {
  readonly el: HTMLElement;
  readonly id: string;
  readonly index: number | null;
  readonly top: number;
}

function parseRowIndex(el: HTMLElement): number | null {
  const idxAttr = el.dataset.timelineRowIndex;
  if (idxAttr !== undefined) {
    const parsed = Number(idxAttr);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isTrailingLiveIndicatorRow(el: HTMLElement): boolean {
  const kind = el.dataset.timelineRowKind;
  return kind === "working" || el.dataset.timelineRowId === "live-activity-row";
}

function pickVisibleAnchor(
  scrollNode: HTMLElement,
  scrollerRect: DOMRect,
  preferredEl: HTMLElement | null,
  resolveRowIndex?: (id: string) => number | null,
): AnchorSample | null {
  const indexOf = (el: HTMLElement, id: string) =>
    parseRowIndex(el) ?? resolveRowIndex?.(id) ?? null;
  if (
    preferredEl &&
    preferredEl.isConnected &&
    scrollNode.contains(preferredEl) &&
    !isTrailingLiveIndicatorRow(preferredEl)
  ) {
    const id = preferredEl.dataset.timelineRowId;
    if (id) {
      const rect = preferredEl.getBoundingClientRect();
      const top = rect.top - scrollerRect.top;
      const bottom = rect.bottom - scrollerRect.top;
      if (rect.height > 8 && bottom > 16 && top <= scrollerRect.height * 0.45) {
        return { el: preferredEl, id, index: indexOf(preferredEl, id), top: roundPx(top) };
      }
    }
  }
  const rows = scrollNode.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
  let bestTopmost: AnchorSample | null = null;
  let bestIndicator: AnchorSample | null = null;
  for (const row of rows) {
    const id = row.dataset.timelineRowId;
    if (!id) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 8) continue;
    const top = rect.top - scrollerRect.top;
    const bottom = rect.bottom - scrollerRect.top;
    if (bottom <= 12 || top >= scrollerRect.height - 12) continue;
    const candidate: AnchorSample = { el: row, id, index: indexOf(row, id), top: roundPx(top) };
    if (isTrailingLiveIndicatorRow(row)) {
      if (!bestIndicator || candidate.top < bestIndicator.top) bestIndicator = candidate;
      continue;
    }
    // Always pick the topmost visible content row (lowest top intersecting the viewport).
    if (!bestTopmost || candidate.top < bestTopmost.top) {
      bestTopmost = candidate;
    }
  }
  return bestTopmost ?? bestIndicator;
}

function formatSignedPx(px: number): string {
  const rounded = Math.round(px);
  return rounded >= 0 ? `+${rounded}px` : `${rounded}px`;
}

function synthesizeWhy(input: {
  readonly scrollDeltaPx: number;
  readonly anchorId: string | null;
  readonly anchorIndex: number | null;
  readonly anchorDeltaPx: number | null;
  readonly uncompensatedDocShiftPx: number | null;
  readonly frameMvcpAdjustPx: number;
  readonly followMode: boolean;
  readonly isGenerating: boolean;
  readonly lastInputKind: ScrollJumpUserInputKind;
  readonly lastInputMsAgo: number | null;
  readonly recentCauses: ReadonlyArray<ScrollJumpCause>;
}): string {
  const {
    scrollDeltaPx,
    anchorId,
    anchorIndex,
    anchorDeltaPx,
    uncompensatedDocShiftPx,
    frameMvcpAdjustPx,
    followMode,
    isGenerating,
    lastInputKind,
    lastInputMsAgo,
    recentCauses,
  } = input;
  const phase = isGenerating ? " while streaming" : "";
  const anchorLabel = anchorId ?? "viewport";

  const legendAdjusts = recentCauses.filter((c) => c.kind === "legend-scroll-adjust");
  const totalMvcpAdjust =
    Math.abs(frameMvcpAdjustPx) >= 1
      ? frameMvcpAdjustPx
      : legendAdjusts.reduce((sum, c) => sum + (c.deltaPx ?? 0), 0);
  const matchingSizeCause =
    uncompensatedDocShiftPx !== null &&
    Math.abs(uncompensatedDocShiftPx) >= ANCHOR_JUMP_THRESHOLD_PX
      ? recentCauses
          .filter(
            (c) =>
              c.kind === "item-size" &&
              (c.aboveOrBelowViewport === "above" ||
                (anchorIndex !== null && c.index !== undefined && c.index < anchorIndex)),
          )
          .sort((a, b) => {
            const aDiff = Math.abs((a.deltaPx ?? 0) - uncompensatedDocShiftPx);
            const bDiff = Math.abs((b.deltaPx ?? 0) - uncompensatedDocShiftPx);
            return aDiff - bDiff;
          })[0]
      : undefined;
  const composerFocus = recentCauses.find((c) => c.kind === "composer-focus");
  const layoutResize = recentCauses
    .filter((c) => c.kind === "layout-resize")
    .sort((a, b) => Math.abs(b.deltaPx ?? 0) - Math.abs(a.deltaPx ?? 0))[0];
  const programmatic = recentCauses
    .filter((c) => c.kind === "programmatic-scroll")
    .sort((a, b) => Math.abs(b.deltaPx ?? 0) - Math.abs(a.deltaPx ?? 0))[0];

  if (matchingSizeCause && uncompensatedDocShiftPx !== null) {
    const verb = (matchingSizeCause.deltaPx ?? 0) >= 0 ? "grew" : "shrank";
    return `row ${matchingSizeCause.itemKey ?? "unknown"} ${verb} ${formatSignedPx(matchingSizeCause.deltaPx ?? 0)} above anchor${phase}; mvcp adjusted ${Math.round(frameMvcpAdjustPx)}px (anchor ${anchorLabel} uncompensated ${formatSignedPx(uncompensatedDocShiftPx)})`;
  }

  if (composerFocus && layoutResize) {
    return `${composerFocus.detail} + ${layoutResize.detail} (${formatSignedPx(layoutResize.deltaPx ?? 0)})${phase}; scrollTop shifted ${formatSignedPx(scrollDeltaPx)} (anchor ${anchorLabel} ${formatSignedPx(anchorDeltaPx ?? 0)})`;
  }

  if (composerFocus) {
    return `${composerFocus.detail}${phase}; scrollTop shifted ${formatSignedPx(scrollDeltaPx)} (anchor ${anchorLabel} ${formatSignedPx(anchorDeltaPx ?? 0)})`;
  }

  if (legendAdjusts.length > 0 && Math.abs(totalMvcpAdjust) >= ANCHOR_JUMP_THRESHOLD_PX) {
    const primary = legendAdjusts.at(-1)!;
    const sourcePart = primary.source ? `source=${primary.source}` : primary.detail;
    const targetPart = primary.anchorId ? `, target=${primary.anchorId}` : "";
    return `mvcp scrollAdjust ${formatSignedPx(totalMvcpAdjust)} (${sourcePart}${targetPart})${phase}; anchor ${anchorLabel} shifted ${formatSignedPx(anchorDeltaPx ?? 0)}`;
  }

  if (programmatic) {
    return `programmatic ${programmatic.caller ?? programmatic.detail} (${formatSignedPx(programmatic.deltaPx ?? scrollDeltaPx)})${phase} with followMode=${String(followMode)}; anchor ${anchorLabel} shifted ${formatSignedPx(anchorDeltaPx ?? 0)}`;
  }

  if (layoutResize) {
    return `layout resize (${layoutResize.detail} ${formatSignedPx(layoutResize.deltaPx ?? 0)})${phase}; scrollTop shifted ${formatSignedPx(scrollDeltaPx)} (anchor ${anchorLabel} ${formatSignedPx(anchorDeltaPx ?? 0)})`;
  }

  const inputPart =
    lastInputKind === "none"
      ? "input=none"
      : `input=${lastInputKind}(${lastInputMsAgo ?? 0}ms ago)`;
  return `scrollTop shifted ${formatSignedPx(scrollDeltaPx)} (anchor ${anchorLabel} delta ${formatSignedPx(anchorDeltaPx ?? 0)})${phase} with followMode=${String(followMode)}, ${inputPart}`;
}

export function attachScrollJumpFlightRecorder(
  scrollNode: HTMLElement,
  initialState: ScrollJumpRuntimeState,
  options?: {
    readonly resolveRowIndex?: (id: string) => number | null;
  },
): ScrollJumpFlightRecorderHandle {
  ensureGlobalHooks();
  const doc = scrollNode.ownerDocument;
  const view = doc.defaultView ?? window;

  let runtimeState = initialState;
  let suppressUntilMs = 0;
  let rafId: number | null = null;
  let lastComposerEventMs = 0;

  // Tiny ring buffer of recent scroll-relevant causes.
  const causes: ScrollJumpCause[] = [];

  // Baseline from the previous settled frame.
  let baseline: {
    readonly threadId: string;
    readonly followMode: boolean;
    readonly snapshot: ScrollJumpSnapshot;
    readonly anchor: AnchorSample | null;
  } | null = null;

  // User input tracking (zero layout reads in hot input listeners).
  let lastInputKind: ScrollJumpUserInputKind = "none";
  let lastInputTsMs = 0;
  let lastInputDeltaPx = 0;
  let frameInputDeltaPx = 0;
  let touchActive = false;
  let lastTouchY: number | null = null;
  let lastTouchEndMs = 0;
  let scrollbarPointerHeld = false;
  let frameMvcpAdjustPx = 0;
  let frameProgrammaticScrollPx = 0;

  const pushCause = (cause: Omit<ScrollJumpCause, "tsMs" | "agoMs">) => {
    const now = performance.now();
    causes.push({ ...cause, tsMs: now });
    while (causes.length > MAX_RECENT_CAUSES * 2) causes.shift();
    if (cause.kind === "composer-focus") {
      lastComposerEventMs = now;
    }
    if (cause.kind === "legend-scroll-adjust" && cause.deltaPx !== undefined) {
      // Avoid double counting if both LegendList's internal hook and the scrollBy spy report the same adjust.
      if (cause.source !== "scrollBy") {
        frameMvcpAdjustPx += cause.deltaPx;
      } else {
        const lastHook = causes
          .slice(0, -1)
          .reverse()
          .find((c) => c.kind === "legend-scroll-adjust" && c.source !== "scrollBy");
        const alreadyCounted =
          lastHook !== undefined &&
          now - lastHook.tsMs < 8 &&
          Math.abs((lastHook.deltaPx ?? 0) - cause.deltaPx) <= 1;
        if (!alreadyCounted) {
          frameMvcpAdjustPx += cause.deltaPx;
        }
      }
    }
    if (cause.kind === "programmatic-scroll" && cause.deltaPx !== undefined) {
      frameProgrammaticScrollPx += cause.deltaPx;
    }
    scheduleSample();
  };

  activeRecorders.set(scrollNode, pushCause);

  const readRecentCauses = (now: number): ScrollJumpCause[] => {
    const cutoff = now - CAUSE_WINDOW_MS;
    while (causes.length > 0 && causes[0]!.tsMs < cutoff) {
      causes.shift();
    }
    return causes.slice(-MAX_RECENT_CAUSES).map((cause) => ({
      ...cause,
      agoMs: Math.max(0, Math.round(now - cause.tsMs)),
    }));
  };

  const resetBaseline = () => {
    if (!scrollNode.isConnected || scrollNode.clientHeight <= 0) {
      baseline = null;
      return;
    }
    const scrollerRect = scrollNode.getBoundingClientRect();
    const snapshot = readSnapshot(scrollNode);
    const anchor = pickVisibleAnchor(
      scrollNode,
      scrollerRect,
      baseline?.anchor?.el ?? null,
      options?.resolveRowIndex,
    );
    baseline = {
      threadId: runtimeState.threadId,
      followMode: runtimeState.followMode,
      snapshot,
      anchor,
    };
    frameInputDeltaPx = 0;
    frameMvcpAdjustPx = 0;
    frameProgrammaticScrollPx = 0;
  };

  const sample = () => {
    rafId = null;
    if (!scrollNode.isConnected || scrollNode.clientHeight <= 0 || scrollNode.scrollHeight <= 0) {
      baseline = null;
      return;
    }
    const now = performance.now();
    if (runtimeState.suppressed || now < suppressUntilMs) {
      resetBaseline();
      return;
    }
    const scrollerRect = scrollNode.getBoundingClientRect();
    const after = readSnapshot(scrollNode);

    if (baseline && baseline.threadId === runtimeState.threadId) {
      const scrollDeltaPx = roundPx(after.scrollTop - baseline.snapshot.scrollTop);
      let afterAnchorTop: number | null = null;
      let anchorDeltaPx: number | null = null;
      let uncompensatedDocShiftPx: number | null = null;
      if (
        baseline.anchor &&
        baseline.anchor.el.isConnected &&
        scrollNode.contains(baseline.anchor.el)
      ) {
        afterAnchorTop = roundPx(baseline.anchor.el.getBoundingClientRect().top - scrollerRect.top);
        anchorDeltaPx = roundPx(afterAnchorTop - baseline.anchor.top);
        // Physics: anchorTop = anchorDocTop - scrollTop, so (anchorDeltaPx + scrollDeltaPx) is
        // the anchor's document-space shift. Subtracting MVCP's same-frame scroll adjustment yields
        // the exact uncompensated visual jump (0 when user scrolls normally OR MVCP compensates cleanly).
        const docShiftPx = anchorDeltaPx + scrollDeltaPx;
        uncompensatedDocShiftPx = roundPx(docShiftPx - frameMvcpAdjustPx);
      }

      const lastInputMsAgo =
        lastInputKind === "none" ? null : Math.max(0, Math.round(now - lastInputTsMs));
      const touchMomentum =
        touchActive || (lastTouchEndMs > 0 && now - lastTouchEndMs <= TOUCH_MOMENTUM_WINDOW_MS);
      const hasRecentUserInput =
        scrollbarPointerHeld ||
        touchMomentum ||
        (lastInputMsAgo !== null && lastInputMsAgo <= ACTIVE_WHEEL_KEY_WINDOW_MS);
      const isActivelyScrolling =
        scrollbarPointerHeld ||
        touchMomentum ||
        (lastInputMsAgo !== null && lastInputMsAgo <= CAUSE_WINDOW_MS);
      const recentComposerActivity =
        lastComposerEventMs > 0 && now - lastComposerEventMs <= CAUSE_WINDOW_MS;

      const shouldMonitor =
        !runtimeState.followMode ||
        !baseline.followMode ||
        isActivelyScrolling ||
        recentComposerActivity;

      if (shouldMonitor) {
        const recent = readRecentCauses(now);
        const inputDirection =
          frameInputDeltaPx !== 0
            ? Math.sign(frameInputDeltaPx)
            : lastInputMsAgo !== null && lastInputMsAgo <= ACTIVE_WHEEL_KEY_WINDOW_MS
              ? Math.sign(lastInputDeltaPx)
              : 0;
        const inputOpposesScroll =
          inputDirection !== 0 &&
          ((inputDirection < 0 &&
            (scrollDeltaPx >= ANCHOR_JUMP_THRESHOLD_PX ||
              (anchorDeltaPx !== null && anchorDeltaPx <= -ANCHOR_JUMP_THRESHOLD_PX))) ||
            (inputDirection > 0 &&
              (scrollDeltaPx <= -ANCHOR_JUMP_THRESHOLD_PX ||
                (anchorDeltaPx !== null && anchorDeltaPx >= ANCHOR_JUMP_THRESHOLD_PX))));

        const internalAdjustCausedAnchorJump =
          anchorDeltaPx !== null &&
          Math.abs(anchorDeltaPx) >= ANCHOR_JUMP_THRESHOLD_PX &&
          (Math.abs(frameProgrammaticScrollPx) >= ANCHOR_JUMP_THRESHOLD_PX ||
            (uncompensatedDocShiftPx !== null &&
              Math.abs(uncompensatedDocShiftPx) >= ANCHOR_JUMP_THRESHOLD_PX));

        const anchorJumped =
          anchorDeltaPx !== null &&
          Math.abs(anchorDeltaPx) >= ANCHOR_JUMP_THRESHOLD_PX &&
          (!hasRecentUserInput ||
            inputOpposesScroll ||
            (uncompensatedDocShiftPx !== null &&
              Math.abs(uncompensatedDocShiftPx) >= ANCHOR_JUMP_THRESHOLD_PX) ||
            internalAdjustCausedAnchorJump);

        const abruptScrollJump =
          Math.abs(scrollDeltaPx) >= SCROLL_JUMP_THRESHOLD_PX &&
          (!hasRecentUserInput || inputOpposesScroll) &&
          (anchorDeltaPx === null || Math.abs(anchorDeltaPx) >= ANCHOR_JUMP_THRESHOLD_PX);

        if (anchorJumped || abruptScrollJump) {
          const event: ScrollJumpEvent = {
            timestamp: new Date().toISOString(),
            threadId: runtimeState.threadId,
            platform: detectPlatform(),
            viewport: readViewportGeometry(),
            before: baseline.snapshot,
            after,
            scrollDeltaPx,
            anchor: {
              id: baseline.anchor?.id ?? null,
              index: baseline.anchor?.index ?? null,
              beforeTop: baseline.anchor?.top ?? null,
              afterTop: afterAnchorTop,
              anchorDeltaPx,
              uncompensatedDocShiftPx,
            },
            state: {
              followMode: runtimeState.followMode,
              isGenerating: runtimeState.isGenerating,
              activeRunId: runtimeState.activeRunId,
              lastUserInput: {
                kind: lastInputKind,
                msAgo: lastInputMsAgo,
                deltaPx: roundPx(frameInputDeltaPx || lastInputDeltaPx),
              },
            },
            recentCauses: recent,
            why: synthesizeWhy({
              scrollDeltaPx,
              anchorId: baseline.anchor?.id ?? null,
              anchorIndex: baseline.anchor?.index ?? null,
              anchorDeltaPx,
              uncompensatedDocShiftPx,
              frameMvcpAdjustPx,
              followMode: runtimeState.followMode,
              isGenerating: runtimeState.isGenerating,
              lastInputKind,
              lastInputMsAgo,
              recentCauses: recent,
            }),
          };

          recordedEvents.push(event);
          while (recordedEvents.length > MAX_IN_MEMORY_EVENTS) recordedEvents.shift();
          for (const listener of subscribers) {
            try {
              listener(event);
            } catch {
              // Isolate test/diagnostic subscribers.
            }
          }
          enqueueForUpload(event);
        }
      }
    }

    const nextAnchor = pickVisibleAnchor(
      scrollNode,
      scrollerRect,
      baseline?.anchor?.el ?? null,
      options?.resolveRowIndex,
    );
    baseline = {
      threadId: runtimeState.threadId,
      followMode: runtimeState.followMode,
      snapshot: after,
      anchor: nextAnchor,
    };
    frameInputDeltaPx = 0;
    frameMvcpAdjustPx = 0;
    frameProgrammaticScrollPx = 0;
  };

  const scheduleSample = () => {
    if (rafId !== null) return;
    rafId = view.requestAnimationFrame(sample);
  };

  // Passive listeners to track user input & scroll without causing layout thrash.
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.deltaY === 0) return;
    const now = performance.now();
    lastInputKind = "wheel";
    lastInputTsMs = now;
    lastInputDeltaPx = event.deltaY;
    frameInputDeltaPx += event.deltaY;
  };
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      touchActive = false;
      lastTouchY = null;
      return;
    }
    touchActive = true;
    lastTouchY = event.touches[0]!.clientY;
    lastInputKind = "touch";
    lastInputTsMs = performance.now();
    lastInputDeltaPx = 0;
  };
  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length !== 1) return;
    const y = event.touches[0]!.clientY;
    const prev = lastTouchY;
    lastTouchY = y;
    if (prev === null) return;
    const delta = prev - y;
    if (Math.abs(delta) < 0.5) return;
    lastInputKind = "touch";
    lastInputTsMs = performance.now();
    lastInputDeltaPx = delta;
    frameInputDeltaPx += delta;
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (event.touches.length === 0) {
      touchActive = false;
      lastTouchY = null;
      lastTouchEndMs = performance.now();
    } else if (event.touches.length === 1) {
      lastTouchY = event.touches[0]!.clientY;
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.target === scrollNode) {
      const rightGap = scrollNode.getBoundingClientRect().right - event.clientX;
      if (rightGap <= Math.max(16, scrollNode.offsetWidth - scrollNode.clientWidth)) {
        scrollbarPointerHeld = true;
        lastInputKind = "pointer";
        lastInputTsMs = performance.now();
        lastInputDeltaPx = 0;
      }
    }
  };
  const onPointerUp = () => {
    scrollbarPointerHeld = false;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "PageUp" ||
      event.key === "PageDown" ||
      event.key === "Home" ||
      event.key === "End" ||
      event.key === " "
    ) {
      lastInputKind = "key";
      lastInputTsMs = performance.now();
      const up =
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey);
      lastInputDeltaPx = up ? -100 : 100;
      frameInputDeltaPx += lastInputDeltaPx;
    }
  };
  const onScroll = () => {
    scheduleSample();
  };

  // Observe composer focus/blur and visualViewport resizes (soft keyboard open/close on iOS/mobile).
  const onDocumentFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('[data-chat-composer-overlay="true"], [data-testid="composer-editor"]')
    ) {
      pushCause({ kind: "composer-focus", detail: "composer-focus" });
    }
  };
  const onDocumentFocusOut = (event: FocusEvent) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('[data-chat-composer-overlay="true"], [data-testid="composer-editor"]')
    ) {
      pushCause({ kind: "composer-focus", detail: "composer-blur" });
    }
  };

  const vv = view.visualViewport;
  let lastVvHeight = vv ? Math.round(vv.height) : null;
  let lastVvOffsetTop = vv ? Math.round(vv.offsetTop) : null;
  const onVisualViewportChange = () => {
    if (!vv) return;
    const nextHeight = Math.round(vv.height);
    const nextOffsetTop = Math.round(vv.offsetTop);
    const heightDelta = lastVvHeight === null ? 0 : nextHeight - lastVvHeight;
    const offsetDelta = lastVvOffsetTop === null ? 0 : nextOffsetTop - lastVvOffsetTop;
    lastVvHeight = nextHeight;
    lastVvOffsetTop = nextOffsetTop;
    if (Math.abs(heightDelta) >= 8 || Math.abs(offsetDelta) >= 8) {
      pushCause({
        kind: "layout-resize",
        detail: `visualViewport height=${nextHeight} offsetTop=${nextOffsetTop}`,
        deltaPx: heightDelta !== 0 ? heightDelta : offsetDelta,
      });
    }
  };

  // Passively spy on scrollNode.scrollBy / scrollNode.scrollTo so LegendList's internal
  // adjustments and any unexpected programmatic scrolls are captured with exact deltas.
  const originalScrollBy = scrollNode.scrollBy;
  const originalScrollTo = scrollNode.scrollTo;
  const spyScrollBy = function (this: HTMLElement, arg0?: ScrollToOptions | number, arg1?: number) {
    const deltaY = typeof arg0 === "number" ? (arg1 ?? 0) : (arg0?.top ?? 0);
    if (Math.abs(deltaY) >= 1) {
      pushCause({
        kind: "legend-scroll-adjust",
        detail: "scroller.scrollBy",
        deltaPx: roundPx(deltaY),
        source: "scrollBy",
      });
    }
    if (typeof arg0 === "number") {
      originalScrollBy.call(this, arg0, arg1 ?? 0);
    } else {
      (originalScrollBy as (this: HTMLElement, options?: ScrollToOptions) => void).call(this, arg0);
    }
  } as HTMLElement["scrollBy"];
  const spyScrollTo = function (this: HTMLElement, arg0?: ScrollToOptions | number, arg1?: number) {
    const targetTop = typeof arg0 === "number" ? arg1 : arg0?.top;
    if (typeof targetTop === "number") {
      const deltaY = targetTop - scrollNode.scrollTop;
      const behavior =
        typeof arg0 === "object" && arg0 !== null ? (arg0.behavior ?? "auto") : "auto";
      if (Math.abs(deltaY) >= 1) {
        pushCause({
          kind: "programmatic-scroll",
          detail: `scroller.scrollTo(${behavior})`,
          caller: `scrollTo:${behavior}`,
          deltaPx: roundPx(deltaY),
        });
      }
    }
    if (typeof arg0 === "number") {
      originalScrollTo.call(this, arg0, arg1 ?? 0);
    } else {
      (originalScrollTo as (this: HTMLElement, options?: ScrollToOptions) => void).call(this, arg0);
    }
  } as HTMLElement["scrollTo"];
  scrollNode.scrollBy = spyScrollBy;
  scrollNode.scrollTo = spyScrollTo;

  scrollNode.addEventListener("scroll", onScroll, { passive: true });
  scrollNode.addEventListener("wheel", onWheel, { passive: true });
  scrollNode.addEventListener("touchstart", onTouchStart, { passive: true });
  scrollNode.addEventListener("touchmove", onTouchMove, { passive: true });
  scrollNode.addEventListener("touchend", onTouchEnd, { passive: true });
  scrollNode.addEventListener("touchcancel", onTouchEnd, { passive: true });
  scrollNode.addEventListener("pointerdown", onPointerDown, { passive: true });
  view.addEventListener("pointerup", onPointerUp, true);
  view.addEventListener("pointercancel", onPointerUp, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("focusin", onDocumentFocusIn, true);
  doc.addEventListener("focusout", onDocumentFocusOut, true);
  vv?.addEventListener("resize", onVisualViewportChange);
  vv?.addEventListener("scroll", onVisualViewportChange);

  const sampleNow = () => {
    if (rafId !== null) {
      view.cancelAnimationFrame(rafId);
      rafId = null;
    }
    sample();
  };
  activeSamplers.add(sampleNow);
  scheduleSample();

  return {
    updateState(next) {
      const threadChanged = next.threadId !== runtimeState.threadId;
      runtimeState = next;
      if (threadChanged) {
        causes.length = 0;
        baseline = null;
        scheduleSample();
      }
    },
    recordCause(cause) {
      pushCause(cause);
    },
    markExpectedJump(_reason, durationMs = 250) {
      suppressUntilMs = Math.max(suppressUntilMs, performance.now() + durationMs);
      scheduleSample();
    },
    flushNow() {
      flushUploadQueue(false);
    },
    dispose() {
      activeSamplers.delete(sampleNow);
      if (rafId !== null) {
        view.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (activeRecorders.get(scrollNode) === pushCause) {
        activeRecorders.delete(scrollNode);
      }
      if (scrollNode.scrollBy === spyScrollBy) scrollNode.scrollBy = originalScrollBy;
      if (scrollNode.scrollTo === spyScrollTo) scrollNode.scrollTo = originalScrollTo;
      scrollNode.removeEventListener("scroll", onScroll);
      scrollNode.removeEventListener("wheel", onWheel);
      scrollNode.removeEventListener("touchstart", onTouchStart);
      scrollNode.removeEventListener("touchmove", onTouchMove);
      scrollNode.removeEventListener("touchend", onTouchEnd);
      scrollNode.removeEventListener("touchcancel", onTouchEnd);
      scrollNode.removeEventListener("pointerdown", onPointerDown);
      view.removeEventListener("pointerup", onPointerUp, true);
      view.removeEventListener("pointercancel", onPointerUp, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("focusin", onDocumentFocusIn, true);
      doc.removeEventListener("focusout", onDocumentFocusOut, true);
      vv?.removeEventListener("resize", onVisualViewportChange);
      vv?.removeEventListener("scroll", onVisualViewportChange);
    },
  };
}
