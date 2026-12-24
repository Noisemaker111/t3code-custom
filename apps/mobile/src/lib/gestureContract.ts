/**
 * Unified native gesture arbitration thresholds for `@t3tools/mobile`.
 *
 * Keeping one shared contract across row swipes, vertical drag handles,
 * pane dividers, and scroll-to-dismiss prevents diagonal slop and nested
 * gesture hijacking between lists, sheets, back-swipe, and drag handles.
 */
export const MOBILE_GESTURE_CONTRACT = {
  /** Vertical drag handles (reorder, command output resize): require clear Y travel and yield on X. */
  verticalHandleActiveOffsetY: [-8, 8] as [number, number],
  verticalHandleFailOffsetX: [-12, 12] as [number, number],

  /** Split-pane horizontal divider: require clear X travel and yield quickly on vertical scroll. */
  paneDividerActiveOffsetX: [-12, 12] as [number, number],
  paneDividerFailOffsetY: [-10, 10] as [number, number],

  /** Row swipe-actions: clear horizontal lead without twitching during diagonal scroll. */
  rowSwipeDragOffsetFromRight: -12,
  rowSwipeFailOffsetY: [-10, 10] as [number, number],

  /** Deliberate upward scroll distance on Android before dismissing the soft keyboard. */
  androidScrollDismissDistancePx: 44,
} as const;
