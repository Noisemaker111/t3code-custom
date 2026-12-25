import type { ModelSelection } from "@t3tools/contracts";

// Context includes the system prompt and tools (about 29k in a fresh Claude thread), and a handoff
// carries up to 16k of history, so below this a switch saves nothing.
export const COMPACT_SWITCH_MIN_TOKENS = 50_000;

export const COMPACT_SWITCH_NOTICE =
  "Switched model with compact handoff to avoid uncached full-history billing";

/**
 * Whether the next turn would re-read a long native conversation uncached. Provider prompt caches
 * are keyed by model and account. Options such as effort keep the native session.
 */
export function needsCompactSwitch(input: {
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
  readonly contextTokens: number;
}): boolean {
  return (
    (input.previous.model !== input.next.model ||
      input.previous.instanceId !== input.next.instanceId) &&
    input.contextTokens >= COMPACT_SWITCH_MIN_TOKENS
  );
}
