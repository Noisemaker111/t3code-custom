# Web UI

## Primitives

Controls come from [`components/ui`](../../apps/web/src/components/ui), and those exports own
their look. Pick a `variant` or `size`; do not restyle one with `className`. If none fits and the
look is a generic concept, add a variant to the component; a look that belongs to one feature stays
in that feature's own component, not in `components/ui`. Layout classes (width, flex, margin,
position) belong on the parent. `shadcn/no-restyle` fails lint on violations.

Don't style a raw `<button>`, `<input>`, `<select>`, or `<textarea>` to look like a control a
primitive provides. Raw elements are right when the element isn't that control: semantic rows, tabs,
resize handles, swatches, editor surfaces, anything whose behavior or geometry differs by design.

## Styles

Style with Tailwind classes in the component that renders the element.

- Global CSS, in [`index.css`](../../apps/web/src/index.css) or any other stylesheet, is only for
  what classes on the owning component can't express: generated Markdown or imperative DOM, custom
  elements and shadow roots, animations, runtime theme variables, and browser or Electron
  integration.
- No `style={{ ... }}` or inline `<style>` for static values a class covers. Values computed at
  runtime are fine.
- Theme-only rules use `@variant dark` and `@variant light`, not `.dark` selectors.

## Composition

The composer banners are the reference.

- [`ComposerBanner.tsx`](../../apps/web/src/components/chat/ComposerBanner.tsx) exports one object
  of small slots. Slots own their classes, take `className`, and spread the rest of their props,
  merging classes with `cn`. Variants and density are props on `Root`. A slot that needs a control
  renders `Button`.
- [`ComposerBannerStack.tsx`](../../apps/web/src/components/chat/ComposerBannerStack.tsx) composes
  the slots and owns only stack behavior: priority, expand and collapse, dismiss transitions.

Build new UI the same way. Compose or extend a component instead of copying its markup and classes.
When a call site repeats a treatment another one already uses, make it a variant or a slot on the
shared component. A new composer banner or notice uses the `ComposerBanner` slots.

## Handlers in large components

V8 gives every closure created in one render a single shared scope. A memoized handler keeps
the scope of the render that created it, and that scope holds the other memoized values of that
render. When handlers in one component change at different times, each keeps an older scope that
holds older handlers, and old renders, with their server config and thread data, stay in memory
for as long as the component is mounted. React Compiler's memoized closures do the same.

In large, long-lived components such as `ChatView` and `ChatComposer`, write handlers as plain
functions and wrap them with [`useStableCallback`](../../apps/web/src/hooks/useStableCallback.ts)
only where they leave the component: props, hook dependency arrays, and effect or memo bodies.
Calls inside the component keep the plain function, so work that resumes after an `await` still
acts on the render it started in. A function that a child calls during render, or after an
`await`, comes from a module-level factory memoized on its inputs, so its closure keeps only
those inputs.

## Thread pop-out windows

A pop-out is an empty `about:blank` window that the main page draws into with a React portal
([`ThreadPopoutHost.tsx`](../../apps/web/src/components/ThreadPopoutHost.tsx)). It is not a second
client: the chat stays in the main page's React tree, so it shares that page's connections, atoms,
drafts and pending sends, and there is nothing to keep in sync between windows. The main window
shows a placeholder for a popped-out thread, so a thread has one editor, one terminal view and one
panel.

A pop-out shows one thread's whole workspace: header, thread details, terminal and right panel.
`ChatView` has three cases. The main window's chat follows the route and takes app-wide actions. A
pop-out's chat is pinned to its thread and draws the same workspace. A side chat leaves its panels
to its parent. A pop-out's panel leaves out the tabs that hold another conversation; they stay
stored for the thread's return. Code that opens such a tab checks `isThreadPoppedOut()` first and
opens the conversation's own page instead, or the click shows nothing.

A link to a side chat that has its own window depends on where the click was, so
`resolveThreadOpenRoute` takes that origin and never guesses it from focus. From a pop-out the
side chat is the destination, and the pop-out's router raises its window. From the main window the
link still opens the parent with the side chat's tab. A clicked quote is not a route question:
only the thread's own window can show it, so `openAssistantCitation` gives the quote to that
window from either origin and leaves the clicking window where it is.

The app has one router, and its location is what the main window shows. A pop-out gets a router
whose `navigate` asks for a place to be shown: in the window of the thread it names, or else in
the main window, which comes to the front. Nothing a pop-out does on its own thread changes the
route, so its quote links are kept in `threadPopoutStore`, not in the URL.

It is desktop only. All of the app's code runs in the main page, and Chromium stops the frames,
timers and resize observers of a page that is covered, minimized or in a background tab, which
freezes every pop-out that page draws. The desktop main process turns background throttling off
for the main window while a pop-out is open. A browser has no such switch.

The code runs in one window and the nodes live in another, so:

- The pop-out's document makes its nodes with the main document's `createElement` and similar
  methods, so nodes that React or a library makes stay instances of the main window's `Element`, and
  `instanceof` checks keep working. Markup parsed from `innerHTML` and events do not: a key pressed
  in a pop-out is a `KeyboardEvent` of that window. Key routing uses `isElementOfAnyWindow()`.
- The globals `window` and `document` are the main window's. Code a pop-out can show reads sizes,
  selection, focus and listeners from `useOwnerWindow()` or from an element's `ownerDocument`.
  A shortcut scope a pop-out registers passes its window as `view`.
- Two chats are mounted at once, each for a different checkout. A listener on the global `window`
  in code both can show makes a key in the main window act on the pop-out's thread. Listen on the
  owner window. A pop-out is not a background thread (`BackgroundThreadContext`): it is in the
  front of its own window.
- State that was one-per-app is one-per-window where a window acts on it: thread find, area focus
  (`workspaceFocus`) and the preview action bus.
- Every portal mounts in `usePortalContainer()`. The `components/ui` popups already do. A bare
  `createPortal(…, document.body)` opens in the main window.
- Toasts draw in the last active window if that window also holds any anchor. Root dialogs
  use `DialogWindow` to stay in the window that opened them and cancel when it closes.
  Each window hosts its own confirmation queue. A terminal close passes its window explicitly
  because focus can move while the app reads settings.
- `openThreadPopout` loads `ChatView` before it lists the window, and the host mounts it without
  `Suspense`. React can delay committing a suspended tree, and
  Tiptap destroys an editor that is not committed right after its first render. A lazy chat
  crashed the composer on the first pop-out of each launch.
- A desktop-hosted browser page is a webview in the main document, and Electron destroys a
  webview that moves. `BrowserSurfaceSlot` does not present it in a pop-out; it offers the way
  back instead.

## React Compiler

The compiler memoizes a component or hook only when it can prove the code follows React's rules.
Anything it can't prove, such as reading a ref during render or calling `setState` from an effect,
makes it skip the whole function without a build error. Lint reports each skip as a
`react(...)` warning with the note "React Compiler skipped optimizing this component or hook".

Every file under `apps/web/src` must compile. Lint makes those rules errors there, and
`t3code/no-manual-memo` rejects `useMemo` and `useCallback`, which the compiler makes redundant;
no upstream rule bans them outright. It also rejects `"use memo"`. The compiler withholds a cache
scope when a value reaches plain function calls on both sides of a hook call. A `"use memo"`
helper forces one, but hides the ordering problem. Fix the order instead: plain uses of a value go
before the hook, or the helper is inlined. A `use*` helper that calls no hook is compiled as a
plain function and caches nothing, so a derived-value helper reads its source hook itself instead
of taking the value as an argument. `t3code/no-hookless-use-function` rejects a `use*` function
that calls no hook. Lint misses some bailouts, notably `try` with `finally` and
`throw` inside `try`, so [`reactCompilerCoverage.test.ts`](../../apps/web/src/reactCompilerCoverage.test.ts)
compiles every file and fails on any skip. Async handlers rarely need `try`: an
atom command settles into a result, so cleanup can follow the `await`. `useStableCallback` still
marks handlers that leave a large component, as described above.

## Compositing and idle GPU hygiene

Keep idle and background-worker views cheap on Electron's Skia/GPU compositor:

- **No full-pane CSS `mask-image` over animated descendants.** A scroll-fade mask on
  `SidebarContent` or `MessagesTimeline` forces Chromium to allocate and recomposite a full-pane
  mask layer whenever any child pulses or spins. Use lightweight `pointer-events-none` edge
  gradient overlays instead.
- **Gate and step every looping animation.** Do not use raw Tailwind 60 fps `animate-spin`,
  `animate-pulse`, `animate-ping`, or `animate-bounce` in production components, and never animate
  non-composited properties like `background-position`. Use stepped utilities
  (`visible-animate-spin`, `visible-status-pulse`, `visible-status-ping`, `live-tool-shine`) with
  [`observeVisibleAnimation`](../../apps/web/src/lib/visibleAnimation.ts) so offscreen and hidden
  animations pause and lockstep indicators align to `startTime = 0`.
- **Keep animated SVGs filter-free and out of `backdrop-filter` glass.** Omit `drop-shadow-*`
  filters on animated `<svg>` elements (`SubagentRobotSvg`), clip `SubagentRobotDock` cleanly above
  `ComposerSurface`'s blur layer, and avoid permanent `will-change` on resting buttons or pills.
  [`visibleAnimation.test.ts`](../../apps/web/src/lib/visibleAnimation.test.ts) guards these rules.

## Phone web (PWA)

Touch input and mobile WebKit behave differently enough from desktop tests to hide real bugs:

- **Synthetic `PointerEvent` tests miss native `pointercancel`.** Real browser touch dragging on a
  vertical scroll container fires `pointercancel` after ~15–20 px unless the horizontal gesture
  claims `touchmove` (`passive: false`) during the active drag and the timeline sets
  `touch-action: pan-y`. [`ChatSwipeSidebar.tsx`](../../apps/web/src/components/ChatSwipeSidebar.tsx)
  also commits on `pointercancel` when the drag already passed the trigger distance, keeps gesture
  listeners mounted across `openMobile` flips via a ref (detaching `touchmove` mid-drag caused
  Chromium to swallow the very next tap's `click`), and moves `getComputedStyle` horizontal-scroller
  checks off `pointerdown` to axis-lock.
- **Keep touch pickers on one native scroll owner.** Switching only `VirtualizedComboboxList` to
  native scroll left raw `<LegendList>` inside `ModelPickerContent`, `BranchPicker`, and
  `FontFamilyPicker`. On `(pointer: coarse)`, render a single native `overflow-y-auto` list without
  `LegendList` recycling or scroll-fade masks, pass `scroll="none"` to `PopoverPopup` when the
  picker owns scrolling, and cap docked popup height to `min(var(--available-height), calc(100dvh - ...))`
  so tall provider lists never push search and favorites off the top of the viewport.
- **Skip blur, SVG grain, and scroll masks on `(pointer: coarse)`.** `backdrop-filter`, SVG
  `feTurbulence` grain, and masked scroll containers stall phone compositors; `index.css` disables
  them on `surface-glass`, `alert-glass`, `dialog-glass`, `dialog-backdrop`, `dropdown-glass`,
  `topbar-scroll-fade`, and `virtualized-scroll-fade`, `ComposerSurface`/`ComposerBanner`/`toast`
  and `ScrollArea` (`scrollFade`) skip them on coarse pointers, and `ProviderModelPicker` skips its
  document-level `passive: false` `touchmove` lock in favor of the backdrop. `Menu`, `Select`, and
  `Combobox` backdrops add `touch-none overscroll-none` to match `Popover`, and `Select` hides
  desktop scroll arrows on touch.
- **Keep root height, fixed controls, and overlays inside safe areas and `visualViewport`.**
  `lib/mobileViewport.ts` (`computeMobileViewportState`, `readVisibleViewportRect`) is the single
  source of truth shared by `MobileViewportChrome`, `lib/softwareKeyboard.ts`, and
  `ComposerCommandMenuLayer`. `#root` uses `--app-safe-area-top-active` (collapsing to `0px` when
  `visualViewport.offsetTop > 0` so iOS Safari never double-insets the notch), and composer bottom
  spacers use `--app-safe-area-bottom-active` (collapsing to `0px` when `data-keyboard-open="true"`
  on both iOS overlay keyboards and Android `interactive-widget=resizes-content`).
  `MobileViewportChrome` also reconciles on `focusin`/`focusout` so `#root` never sticks pinned
  after an input blurs, and `ComposerCommandMenuLayer` subscribes to `window.visualViewport` so
  `/` and `@` menus stay above the soft keyboard.
- **One unified mobile swipe engine and no ancestor `touch-action: pan-y` over horizontal scrollers.**
  `lib/mobileSwipeEngine.ts` owns axis locking (`12px` threshold, `2:1` horizontal dominance),
  rolling velocity sampling, click suppression, multi-touch/pinch-zoom cancellation, and blocked
  surfaces (inputs, dialogs, popovers, menus, backdrops of other sheets, composer, terminal, and
  horizontal scrollers) for both `ChatSwipeSidebar` and `RightPanelSheet`. Physical directions match
  drawer geometry: swipe right from the left-to-center zone (past the 24 px browser back-edge dead
  zone; 0 px in standalone PWA) pulls open the left sidebar, swipe left closes it, and swipe right
  closes the right panel (keeping its close transition alive until `transitionend`). Neither
  `MessagesTimeline`, `RightPanelSheet`, nor `Sidebar` sets ancestor `touch-action: pan-y`, so
  nested code blocks, Markdown tables, diagrams, diffs, tab strips, and Ghostty terminals always
  pan horizontally on touch. `RightPanelTabs` excludes touch pointers from its 6 px drag-to-reorder
  sensor, and `preserveReadingPosition` / `timelineViewport` skip synchronous `caretRangeFromPoint`
  and repeated `getComputedStyle` scans during active touch scrolls. Run
  `bun apps/web/scripts/verify-mobile-machines.ts` to check the viewport, keyboard, swipe, and
  timeline-follow state machines.
- **Inputs under 16 px trigger iOS Safari auto-zoom, and focus tooltips stick on touch.**
  Inputs, textareas, prompt editors, and inline rename fields use `pointer-coarse:text-base` (or
  `--font-size-prompt-touch`) at all widths so iPads and landscape phones stay zoom-free.
  `useSharedTooltip` suppresses `:focus-visible` popups on `(any-hover: none) and (pointer: coarse)`
  so programmatic focus after closing a mobile sheet never leaves a desktop shortcut tooltip stuck
  on screen.
- **Hold detected PWA updates until idle without dropping them.** `MobileBuildUpdates` keeps the
  pending entry when the user is typing, in a dialog/menu, or inside the reload cooldown, watches
  overlay closure with a `MutationObserver`, and schedules cooldown-expiry retries. T3 Code ships
  no service worker (the server sends `no-cache` on HTML and `immutable` on hashed assets), and
  `layerWakeups` listens for `pageshow` (`event.persisted`) for instant reconnect on phone wake.
- **Convert `meta[name="theme-color"]` to `#rrggbb`.** `syncBrowserChromeTheme` resolves OKLCH/CSS
  colors to hex so mobile Safari and Android WebViews honor the active theme color.

Open gaps left out of this pass: initial bundle parse still dominates cold phone loads under CPU
throttling; `DashboardPulseStrip` cards overflow/truncate at 390 px when hub data loads; `hubApi`
targets `http://127.0.0.1:3775`; and verification used emulated Chromium (touch + 4× CPU throttle)
rather than WebKit (local `webkit-2287` mismatches `playwright-core`'s expected `webkit-2370`) or a
real iPhone Safari PWA.
