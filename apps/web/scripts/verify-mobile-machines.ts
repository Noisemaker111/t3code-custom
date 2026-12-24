import {
  canStartLeftSidebarOpenSwipe,
  canStartRightPanelOpenSwipe,
  classifySwipeAxis,
  openSidebarZoneMaxX,
  pushVelocitySample,
  shouldCommitHorizontalSwipe,
  type VelocitySample,
} from "../src/lib/mobileSwipeEngine";
import { computeMobileViewportState, type MobileViewportBaseline } from "../src/lib/mobileViewport";
import { createSoftwareKeyboardStore } from "../src/lib/softwareKeyboard";
import {
  FOLLOWING,
  navigationReleasesFollow,
  transitionTimelineFollow,
} from "../src/components/chat/timelineFollowMachine";

let passed = 0;

function assertEqual<T>(actual: T, expected: T, label = ""): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `Assertion failed${label ? ` (${label})` : ""}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertDeepEqual<T>(actual: T, expected: T): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(`Assertion failed: expected ${expectedJson}, got ${actualJson}`);
  }
}

const assert = {
  equal: assertEqual,
  deepEqual: assertDeepEqual,
};

function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

check(
  "iOS Safari overlay keyboard pins #root and collapses both safe areas when offsetTop > 0",
  () => {
    const idle = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 844,
        visualWidth: 390,
        visualOffsetTop: 0,
        visualScale: 1,
        editableFocused: false,
        virtualKeyboardHeight: 0,
      },
      null,
    );
    assert.equal(idle.resized, false);
    assert.equal(idle.keyboardOpen, false);
    assert.equal(idle.collapseTopSafeArea, false);
    assert.equal(idle.collapseBottomSafeArea, false);

    const open = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 500,
        visualWidth: 390,
        visualOffsetTop: 48,
        visualScale: 1,
        editableFocused: true,
        virtualKeyboardHeight: 0,
      },
      idle.baseline,
    );
    assert.equal(open.resized, true);
    assert.equal(open.keyboardOpen, true);
    assert.equal(open.heightPx, 500);
    assert.equal(open.offsetTopPx, 48);
    assert.equal(open.collapseTopSafeArea, true);
    assert.equal(open.collapseBottomSafeArea, true);
  },
);

check(
  "Android Chrome resizes-content keyboard detected when innerHeight shrinks with visualViewport",
  () => {
    const idle = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 844,
        visualWidth: 390,
        visualOffsetTop: 0,
        visualScale: 1,
        editableFocused: false,
        virtualKeyboardHeight: 0,
      },
      null,
    );
    const androidKeyboard = computeMobileViewportState(
      {
        innerHeight: 520,
        visualHeight: 520,
        visualWidth: 390,
        visualOffsetTop: 0,
        visualScale: 1,
        editableFocused: true,
        virtualKeyboardHeight: 0,
      },
      idle.baseline,
    );
    assert.equal(androidKeyboard.resized, false);
    assert.equal(androidKeyboard.keyboardOpen, true);
    assert.equal(androidKeyboard.collapseBottomSafeArea, true);
    assert.equal(androidKeyboard.collapseTopSafeArea, false);
  },
);

check(
  "ignores browser toolbar resizes under 150px and releases state on pinch-zoom or blur",
  () => {
    const baseline: MobileViewportBaseline = { width: 390, fullHeight: 844 };
    const toolbar = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 700,
        visualWidth: 390,
        visualOffsetTop: 0,
        visualScale: 1,
        editableFocused: false,
        virtualKeyboardHeight: 0,
      },
      baseline,
    );
    assert.equal(toolbar.keyboardOpen, false);
    assert.equal(toolbar.resized, false);

    const pinched = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 400,
        visualWidth: 200,
        visualOffsetTop: 60,
        visualScale: 2,
        editableFocused: true,
        virtualKeyboardHeight: 0,
      },
      baseline,
    );
    assert.equal(pinched.keyboardOpen, false);
    assert.equal(pinched.resized, false);

    const blurred = computeMobileViewportState(
      {
        innerHeight: 844,
        visualHeight: 844,
        visualWidth: 390,
        visualOffsetTop: 12,
        visualScale: 1,
        editableFocused: false,
        virtualKeyboardHeight: 0,
      },
      baseline,
    );
    assert.equal(blurred.resized, false);
  },
);

check("software keyboard store notifies on iOS overlay resize transitions", () => {
  const viewport = Object.assign(new EventTarget(), {
    width: 390,
    height: 844,
    offsetTop: 0,
    scale: 1,
  });
  const win = {
    innerHeight: 844,
    visualViewport: viewport,
    navigator: {},
  };
  const store = createSoftwareKeyboardStore(win as unknown as Window, false);
  const changes: boolean[] = [];
  const unsubscribe = store.subscribe(() => changes.push(store.getSnapshot()));

  assert.equal(store.getSnapshot(), false);
  viewport.height = 500;
  viewport.dispatchEvent(new Event("resize"));
  assert.equal(store.getSnapshot(), true);
  viewport.height = 844;
  viewport.dispatchEvent(new Event("resize"));
  assert.equal(store.getSnapshot(), false);
  assert.deepEqual(changes, [true, false]);
  unsubscribe();
});

check("swipe axis classification enforces 12px lock and 2:1 horizontal dominance", () => {
  assert.equal(classifySwipeAxis(11, 0), "pending");
  assert.equal(classifySwipeAxis(0, 11), "pending");
  assert.equal(classifySwipeAxis(12, 6), "horizontal");
  assert.equal(classifySwipeAxis(-16, 7), "horizontal");
  assert.equal(classifySwipeAxis(12, 7), "vertical");
  assert.equal(classifySwipeAxis(20, 15), "vertical");
  assert.equal(classifySwipeAxis(2, -14), "vertical");
});

check("left sidebar swipe enforces physical direction and OS edge dead zone", () => {
  assert.equal(openSidebarZoneMaxX(390), 234);
  assert.equal(openSidebarZoneMaxX(200), 200);
  assert.equal(openSidebarZoneMaxX(1200), 380);

  assert.equal(
    canStartLeftSidebarOpenSwipe({
      dx: 20,
      startFromLeftEdge: 40,
      mainWidth: 390,
      edgeDeadZonePx: 24,
    }),
    true,
  );
  assert.equal(
    canStartLeftSidebarOpenSwipe({
      dx: 20,
      startFromLeftEdge: 12,
      mainWidth: 390,
      edgeDeadZonePx: 24,
    }),
    false,
  );
  assert.equal(
    canStartLeftSidebarOpenSwipe({
      dx: 20,
      startFromLeftEdge: 12,
      mainWidth: 390,
      edgeDeadZonePx: 0,
    }),
    true,
  );
  assert.equal(
    canStartLeftSidebarOpenSwipe({
      dx: -120,
      startFromLeftEdge: 120,
      mainWidth: 390,
      edgeDeadZonePx: 0,
    }),
    false,
  );
  assert.equal(
    canStartLeftSidebarOpenSwipe({
      dx: 120,
      startFromLeftEdge: 260,
      mainWidth: 390,
      edgeDeadZonePx: 0,
    }),
    false,
  );
});

check("right panel swipe requires leftward drag from right half", () => {
  assert.equal(
    canStartRightPanelOpenSwipe({
      dx: -20,
      startFromLeftEdge: 300,
      mainWidth: 390,
      edgeDeadZonePx: 24,
    }),
    true,
  );
  assert.equal(
    canStartRightPanelOpenSwipe({
      dx: -20,
      startFromLeftEdge: 100,
      mainWidth: 390,
      edgeDeadZonePx: 24,
    }),
    false,
  );
  assert.equal(
    canStartRightPanelOpenSwipe({
      dx: 20,
      startFromLeftEdge: 300,
      mainWidth: 390,
      edgeDeadZonePx: 24,
    }),
    false,
  );
});

check(
  "swipe commit honors full drag, fast flick, pull-back cancel, vertical drift, and deduped samples",
  () => {
    const samples: VelocitySample[] = [];
    pushVelocitySample(samples, 100, 0);
    pushVelocitySample(samples, 100, 0);
    pushVelocitySample(samples, 145, 50);
    assert.equal(samples.length, 2);

    assert.equal(
      shouldCommitHorizontalSwipe({
        dx: 45,
        dy: 4,
        direction: 1,
        samples,
        endX: 145,
        endTime: 50,
      }),
      true,
    );
    assert.equal(
      shouldCommitHorizontalSwipe({
        dx: 45,
        dy: 0,
        direction: 1,
        samples: [
          { x: 100, time: 0 },
          { x: 145, time: 300 },
        ],
        endX: 145,
        endTime: 300,
      }),
      false,
    );
    assert.equal(
      shouldCommitHorizontalSwipe({
        dx: 30,
        dy: 0,
        direction: 1,
        samples: [
          { x: 240, time: 100 },
          { x: 130, time: 150 },
        ],
        endX: 130,
        endTime: 150,
      }),
      false,
    );
    assert.equal(
      shouldCommitHorizontalSwipe({
        dx: -80,
        dy: 20,
        direction: -1,
        samples: [
          { x: 200, time: 0 },
          { x: 120, time: 500 },
        ],
        endX: 120,
        endTime: 500,
      }),
      true,
    );
    assert.equal(
      shouldCommitHorizontalSwipe({
        dx: 85,
        dy: 50,
        direction: 1,
        samples: [
          { x: 100, time: 0 },
          { x: 185, time: 100 },
        ],
        endX: 185,
        endTime: 100,
      }),
      false,
    );
  },
);

check(
  "timeline follow releases on upward touch drag and re-arms only after leaving and returning to end",
  () => {
    assert.equal(
      navigationReleasesFollow(
        { source: "touch", direction: "up" },
        { contentScrollsUp: () => true, awayFromEnd: () => false },
      ),
      true,
    );
    assert.equal(
      navigationReleasesFollow(
        { source: "touch", direction: "down" },
        { contentScrollsUp: () => true, awayFromEnd: () => false },
      ),
      false,
    );

    let state = transitionTimelineFollow(FOLLOWING, { type: "navigated" });
    assert.deepEqual(state, { mode: "released", atEnd: true });
    state = transitionTimelineFollow(state, { type: "reachedEnd" });
    assert.deepEqual(state, { mode: "released", atEnd: true });
    state = transitionTimelineFollow(state, { type: "leftEnd" });
    assert.deepEqual(state, { mode: "released", atEnd: false });
    state = transitionTimelineFollow(state, { type: "reachedEnd" });
    assert.deepEqual(state, FOLLOWING);
  },
);

console.log(`\nAll ${passed} mobile state-machine checks passed.`);
