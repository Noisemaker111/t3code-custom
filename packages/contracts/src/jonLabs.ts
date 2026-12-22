import * as Schema from "effect/Schema";

/**
 * Jon's Labs: one catalog entry drives the Labs toggles, the `t3_jon_lab_*`
 * tools, and each feature's gate. Never list a feature whose gate is not wired.
 */
export const JonLabFeatureId = Schema.Literals([
  "upgrade-buttons",
  "sidebar-tabs",
  "ettin-page",
  "compute-page",
  "telemetry-page",
  "hub-remote-pages",
  "token-control-page",
  "design-page",
  "dashboard-strip",
  "festive-themes",
  "thread-companion",
  "open-asks-bar",
  "subagent-robot-dock",
  "chat-swipe-sidebar",
  "ettin",
  "ettin-planning",
  "next-move-dialogue",
  "run-supervisor",
  "mobile-build-updates",
  "cross-project-delegation",
  "no-fable-agents",
  "worker-secret-cards",
  "helper-cap",
  "stop-handoff",
  "isolated-agent-preview",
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
    id: "upgrade-buttons",
    title: "Upgrade buttons",
    description:
      "Four buttons at the bottom of the sidebar: Backend (build, install and relaunch T3 on the newest server), Frontend (build and publish the UI, then reload), T3 update (start an agent that merges the latest upstream T3 nightly into the fork), and Providers (update Codex, Claude and OpenCode). The first three need the local Customize hub.",
    offDescription:
      "The upgrade row disappears from the sidebar. Builds, releases and provider updates still work from their scripts and Settings.",
    defaultEnabled: true,
  },
  {
    id: "sidebar-tabs",
    title: "Sidebar tabs",
    description:
      "The tab row under the wordmark: Dashboard, Ettin, Telemetry & Analytics, Token Control, Compute, and Design. Individual tabs can still be switched off on their own below.",
    offDescription:
      "The whole tab row disappears from the sidebar. The stock sidebar navigation (New thread, projects, threads) is unaffected.",
    defaultEnabled: true,
  },
  {
    id: "ettin-page",
    title: "Ettin page",
    description:
      "The Ettin tab: the on/off switch for Ettin, its health, which models it routed recent work to and how that went, plus brain details and the private learning history.",
    offDescription:
      "The Ettin tab disappears, and /ettin shows a turned-off notice instead of the page. Ettin itself keeps running; switch it off with the Ettin entry below.",
    defaultEnabled: true,
  },
  {
    id: "telemetry-page",
    title: "Telemetry & Analytics page",
    description:
      "The Telemetry & Analytics tab: speed, traffic, errors, uptime, visitors, shipping and spend for every project, reached from the sidebar tabs, /telemetry or /analytics.",
    offDescription:
      "The Telemetry & Analytics menu entry disappears, and /telemetry and /analytics show a turned-off notice. Telemetry is still collected.",
    defaultEnabled: true,
  },
  {
    id: "hub-remote-pages",
    title: "Jon's pages on phone and other computers",
    description:
      "A phone or another browser signed in to this T3 server can load the data behind Telemetry & Analytics, Token Control, Compute, Design and the new-thread dashboard, read-only, through the server.",
    offDescription:
      "Only a browser on this computer can load that data; elsewhere the pages stay empty.",
    defaultEnabled: true,
  },
  {
    id: "compute-page",
    title: "Compute page",
    description:
      "The Compute page showing this machine's CPU/GPU/RAM pool, live jobs, and inline Guard/Routing controls, reached from the sidebar tabs or /compute.",
    offDescription:
      "The Compute menu entry disappears, and /compute shows a turned-off notice instead of the page. No pool polling happens from the UI.",
    defaultEnabled: true,
  },
  {
    id: "token-control-page",
    title: "Token Control page",
    description:
      "The Token Control tab for everything tokens and agents: plan quotas, GCP credits, model burn, per-project output, Ettin routing, bottlenecks, and trace inspection.",
    offDescription:
      "The Token Control tab disappears, and /token-control shows a turned-off notice instead of the page.",
    defaultEnabled: true,
  },
  {
    id: "design-page",
    title: "Design page",
    description:
      "The Design tab (replaces Whiteboard): embeds Quilt, a local open-source infinite canvas for multi-screen HTML designs, prototypes, design systems, and MCP agent editing across all projects.",
    offDescription:
      "The Design tab disappears, and /design shows a turned-off notice instead of the page.",
    defaultEnabled: true,
  },
  {
    id: "dashboard-strip",
    title: "New-thread dashboard",
    description:
      "Under the composer of a new thread: running threads, plan limits, token burn, where agent time goes, sites, workers and projects, read from the local Customize hub.",
    offDescription:
      "A new thread shows only the composer, and nothing is read from the hub for it.",
    defaultEnabled: true,
  },
  {
    id: "festive-themes",
    title: "Festive (custom published) themes",
    description:
      "Custom themes published into this machine's T3 themes folder (for example from the customize repo): offered in Appearance and the command palette, and applicable by agents with the theme tools. Built-in themes are not part of this lab.",
    offDescription:
      "Published themes disappear from Appearance and the command palette and can no longer be applied or published to; built-in themes keep working. A festive theme already active stays until you pick another.",
    defaultEnabled: true,
  },
  {
    id: "thread-companion",
    title: "Thread companion (quick-ask)",
    description:
      "Above the composer: quick questions can be answered in a side lane instead of becoming a main-model turn, and their answer cards show here with follow-up and promote-to-chat actions.",
    offDescription:
      "Every prompt goes to the main chat model as a normal turn. No side-lane routing and no quick-answer cards.",
    defaultEnabled: true,
  },
  {
    id: "open-asks-bar",
    title: "Open-ask strips",
    description:
      "Asks recorded from the conversation stack up as strips above the composer, each showing when it was asked, ready to paste into the composer, send, or remove.",
    offDescription:
      "No open-ask strips are shown above the composer, and your sends are no longer recorded as asks. Quick-ask is unaffected.",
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
    id: "chat-swipe-sidebar",
    title: "Swipe to sidebar",
    description:
      "On a touch screen in a chat, swiping right from the left portion of the chat (or swiping left anywhere) opens the sidebar (the mobile drawer, or the desktop sidebar if it was collapsed), so you can leave the chat and pick a thread without reaching for the toggle button. On mobile the drawer follows your finger while swiping: drag back or release short to cancel, and swipe left on the open drawer (or tap the backdrop, or tap the thread you are already on) to return to the chat. Vertical scrolling, text fields, code and diff panels, dialogs, previews, and terminals are left alone.",
    offDescription: "Touch swipes in the chat do nothing. Use the sidebar toggle button as before.",
    defaultEnabled: true,
  },
  {
    id: "ettin",
    title: "Ettin",
    description:
      "Ettin, the local routing brain (ettin-serve), picks the model, provider and effort for delegated workers and for threads an agent starts without naming a model (t3_thread_launch, create_threads, and schedule_task runs in new threads), sorts quick asks from main-chat turns, and, with planning on, adds planning hints. When Ettin cannot pick for a new thread, the launch is refused rather than started on the agent's own model. Takes effect on the next delegation or prompt.",
    offDescription:
      "Delegated workers and agent-started threads inherit their parent's model and settings, no planning hints or scope checks are added, and T3 sends nothing to ettin-serve to route (quick asks fall back to their own router).",
    defaultEnabled: true,
  },
  {
    id: "no-fable-agents",
    title: "No Claude Fable for agents",
    description:
      "Agents never start Claude Fable: delegate_task, delegate_batch, create_threads, t3_thread_launch and schedule_task refuse a Fable model, orchestrator_capabilities and Ettin never see one, and work from a chat running Fable starts on Opus instead. Your own model picker is unaffected.",
    offDescription:
      "Agents can list, pick and inherit Fable again, as in stock T3. Ettin still never routes to it.",
    defaultEnabled: true,
  },
  {
    id: "ettin-planning",
    title: "Ettin delegation planning",
    description:
      "While Ettin is on: suggest independent checks before substantial work and return inline or oversized briefs to the lead.",
    offDescription:
      "Skip planning hints and scope checks. Ettin still routes delegated workers while it is on.",
    defaultEnabled: true,
  },
  {
    id: "next-move-dialogue",
    title: "Next-move dialogue bar",
    description:
      "After an agent reply, compact reply options live inside the top of the composer. When questions are still waiting on you (older unanswered ones included), each shows as a short row with quick answers and an Other input so you can answer some, skip others, add free text, and send everything as one message. Otherwise a single tight row shows a few plain replies for the moment, or nothing extra when there is nothing to answer. No category tags or separate card. Off disables both the UI and Ettin feedback requests.",
    offDescription:
      "No options appear inside the composer after replies, and T3 sends nothing to Ettin for it: no option requests and no click or typing feedback.",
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
  {
    id: "mobile-build-updates",
    title: "Mobile frontend updates",
    description:
      "Check for a new web build on resume and every minute. Reload idle mobile and installed clients with state restoration.",
    offDescription: "Keep the current build until the app reloads manually.",
    defaultEnabled: true,
  },
  {
    id: "cross-project-delegation",
    title: "Cross-project delegation",
    description:
      "A thread can delegate a task into any other project on this machine with `delegate_task` or `delegate_batch` and `target.projectId`. The child runs in that project's folder (or a worktree of it) under that project's instructions, and stays a child of the delegating thread: routing, status, cancel, the robot dock and completion wakes work as for a same-project child.",
    offDescription:
      "A delegated task with another local project's `target.projectId` is refused, as in stock T3. Same-project tasks and tasks on linked machines are unaffected; children already running in other projects keep running.",
    defaultEnabled: true,
  },
  {
    id: "worker-secret-cards",
    title: "Worker secret cards in the sending thread",
    description:
      "When a delegated worker, at any depth, asks for a secret, its card also shows above the composer of the thread that sent the work, so you can fill it in where you are reading. The value still goes only to the worker that asked.",
    offDescription:
      "A worker's secret card shows only inside the worker's own thread, as in stock T3; the sending thread just marks that a subagent needs input.",
    defaultEnabled: true,
  },
  {
    id: "helper-cap",
    title: "2 helpers per chat",
    description:
      "A chat runs at most 2 delegated helpers at once (delegate_task and delegate_batch children, here or on a linked machine). A third local helper waits in the chat's queue, separate checkout included, and starts by itself when one finishes or is stopped; task_cancel removes a waiting one before it starts. Stopping the chat cancels its waiting helpers. A third helper for a linked machine is still refused, naming the two running. A provider's own built-in subagents are not counted.",
    offDescription:
      "No per-chat limit: every delegate_task child starts at once and a batch runs up to its own maxConcurrent, as in stock T3. Helpers already waiting start when the next running helper finishes.",
    defaultEnabled: true,
  },
  {
    id: "stop-handoff",
    title: "Stop handoffs",
    description:
      "When a delegated helper is stopped, T3 writes a Stop handoff into its thread from what it recorded: who stopped it and why, the helper's last words, the files it edited, whether it committed, its last command, and its branch and checkout. task_cancel returns that handoff to the chat that stopped it, and any other stop delivers it as the helper's result.",
    offDescription:
      "A stopped helper's result is only its last message, as in stock T3, and task_cancel returns just the task's status.",
    defaultEnabled: true,
  },
  {
    id: "isolated-agent-preview",
    title: "Isolated agent preview",
    description:
      "Agent preview tools (preview_open, preview_navigate, preview_act) default to an empty incognito profile, refuse persistent login profiles, and block Google sign-in pages and popup windows on agent-controlled tabs. Your own browser tabs and logins stay untouched.",
    offDescription:
      "Agent preview tools can use reported desktop browser profiles again and follow Google sign-in links in headless tabs. Agent-led desktop popups and Google sign-in redirects stay blocked.",
    defaultEnabled: true,
  },
];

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

/** Planning is a sub-control of Ettin: it never runs while the main Ettin switch is off. */
export function isEttinPlanningEnabled(
  enabled: Readonly<Record<string, boolean>> | null | undefined,
): boolean {
  return isJonLabEnabled(enabled, "ettin") && isJonLabEnabled(enabled, "ettin-planning");
}

export const JON_LABS_GUIDE =
  "Jon's Labs are Jon-custom features of this T3 fork, each individually switchable. " +
  "State lives in the server setting `jonLabsEnabled` (missing id = that feature's default). " +
  "Call `t3_jon_lab_list` for the current state and what each feature does. " +
  "Call `t3_jon_lab_set` only when the user asks to turn features on or off. " +
  "A new Jon-custom feature is not done until it has an entry in JON_LAB_FEATURES " +
  "(packages/contracts/src/jonLabs.ts), its surface checks isJonLabEnabled, and both " +
  "the Labs toggles and these tools pick it up from the catalog automatically.";
