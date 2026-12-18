import * as Schema from "effect/Schema";

/**
 * Jon's Labs: one catalog entry drives the Labs toggles, the `t3_jon_lab_*`
 * tools, and each feature's gate. Never list a feature whose gate is not wired.
 */
export const JonLabFeatureId = Schema.Literals([
  "wordmark-menu",
  "compute-page",
  "token-control-page",
  "whiteboard-page",
  "thread-companion",
  "subagent-robot-dock",
  "run-supervisor",
]);
export type JonLabFeatureId = typeof JonLabFeatureId.Type;

export interface JonLabFeature {
  readonly id: JonLabFeatureId;
  readonly title: string;
  readonly description: string;
  readonly offDescription: string;
  readonly defaultEnabled: boolean;
}

export const JON_LAB_FEATURES: ReadonlyArray<JonLabFeature> = [
  {
    id: "wordmark-menu",
    title: "Wordmark menu",
    description:
      "The T3 Code wordmark at the top-left of the sidebar is a dropdown: Dashboard and Compute shortcuts, rebuild/choose/restore the custom frontend, reload the window, and restart a custom backend.",
    offDescription:
      "The wordmark becomes a plain label again. None of those actions are reachable from it; the app itself works as stock.",
    defaultEnabled: true,
  },
  {
    id: "compute-page",
    title: "Compute page",
    description:
      "The Compute tab showing this machine's CPU/GPU/RAM pool, live jobs, and inline Guard/Routing controls, reached from the sidebar tabs and the wordmark menu.",
    offDescription:
      "The Compute tab and menu entry disappear, and /compute shows a turned-off notice instead of the page. No pool polling happens from the UI.",
    defaultEnabled: true,
  },
  {
    id: "token-control-page",
    title: "Token Control page",
    description: "The Token Control tab for local token/Ettin telemetry and routing state.",
    offDescription:
      "The Token Control tab disappears, and /token-control shows a turned-off notice instead of the page.",
    defaultEnabled: true,
  },
  {
    id: "whiteboard-page",
    title: "Whiteboard page",
    description:
      "The Whiteboard tab: a shared canvas with a sticky chat composer that can draw and map threads.",
    offDescription:
      "The Whiteboard tab disappears, and /whiteboard shows a turned-off notice instead of the page.",
    defaultEnabled: true,
  },
  {
    id: "thread-companion",
    title: "Thread companion (quick-ask and open asks)",
    description:
      "Above the composer: quick questions can be answered in a side lane instead of becoming a main-model turn, their answer cards show here, and asks extracted from the conversation stack up as open-ask strips you can paste, send, or remove.",
    offDescription:
      "Every prompt goes to the main chat model as a normal turn. No side-lane routing, no quick-answer cards, and no open-ask strips are recorded from composer sends or shown.",
    defaultEnabled: true,
  },
  {
    id: "subagent-robot-dock",
    title: "Subagent robot dock",
    description:
      "The row of animated robots above the composer that mirror running subagents (pose per state) and open the subagent's conversation when clicked.",
    offDescription:
      "The robots are not rendered above the composer. Subagents themselves are unaffected.",
    defaultEnabled: true,
  },
  {
    id: "run-supervisor",
    title: "Run supervisor",
    description:
      "A server reactor that steers threads out of ruts: it interrupts repeated polling, repeated identical failures with no new hypothesis, stale-baseline debugging, and commands silent for minutes, and escalates to the parent thread when a delegate keeps spinning.",
    offDescription:
      "The reactor ignores every turn item and stops its silent-command sweep. Threads run unsupervised, exactly as stock; the moves it would have made simply never happen.",
    defaultEnabled: true,
  },
];

const JON_LAB_FEATURE_IDS: ReadonlySet<string> = new Set(JON_LAB_FEATURES.map((f) => f.id));

export function isJonLabFeatureId(value: string): value is JonLabFeatureId {
  return JON_LAB_FEATURE_IDS.has(value);
}

export function jonLabFeatureById(id: JonLabFeatureId): JonLabFeature {
  const feature = JON_LAB_FEATURES.find((candidate) => candidate.id === id);
  if (feature === undefined) throw new Error(`Unknown Jon Lab feature: ${id}`);
  return feature;
}

/** Missing ids use the feature's default, so new features appear in their default state. */
export function isJonLabEnabled(
  enabled: Readonly<Record<string, boolean>> | null | undefined,
  id: JonLabFeatureId,
): boolean {
  return enabled?.[id] ?? jonLabFeatureById(id).defaultEnabled;
}

export function withJonLabEnabled(
  enabled: Readonly<Record<string, boolean>>,
  id: JonLabFeatureId,
  value: boolean,
): Record<string, boolean> {
  return { ...enabled, [id]: value };
}

export const JON_LABS_GUIDE =
  "Jon's Labs are Jon-custom features of this T3 fork, each individually switchable. " +
  "State lives in the server setting `jonLabsEnabled` (missing id = that feature's default). " +
  "Call `t3_jon_lab_list` for the current state and what each feature does. " +
  "Call `t3_jon_lab_set` only when the user asks to turn features on or off. " +
  "A new Jon-custom feature is not done until it has an entry in JON_LAB_FEATURES " +
  "(packages/contracts/src/jonLabs.ts), its surface checks isJonLabEnabled, and both " +
  "the Labs toggles and these tools pick it up from the catalog automatically.";
