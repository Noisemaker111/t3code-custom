import * as Schema from "effect/Schema";

/**
 * Jon's Labs: one catalog entry drives the Labs toggles, the `t3_jon_lab_*`
 * tools, and each feature's gate. Never list a feature whose gate is not wired.
 */
export const JonLabFeatureId = Schema.Literals([
  "upgrade-buttons",
  "sidebar-tabs",
  "compute-page",
  "checks-page",
  "telemetry-page",
  "hub-remote-pages",
  "token-control-page",
  "design-page",
  "whiteboard-page",
  "dashboard-strip",
  "festive-themes",
  "thread-companion",
  "open-asks-bar",
  "subagent-robot-dock",
  "chat-swipe-sidebar",
  "run-supervisor",
  "mobile-build-updates",
  "cross-project-delegation",
  "worker-secret-cards",
  "helper-cap",
  "stop-handoff",
  "isolated-agent-preview",
  "handoff-text",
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
      "Three buttons at the bottom of the sidebar: Upgrade T3 (release the newest build to the server, then reload), T3 nightly (open a chat in the T3 Code project that asks an agent to merge the latest upstream T3 into the fork), and Providers (update Codex, Claude and OpenCode). Upgrade T3 shows where T3 runs as an installed release.",
    offDescription:
      "The upgrade row disappears from the sidebar. Builds, releases and provider updates still work from their scripts and Settings.",
    defaultEnabled: true,
  },
  {
    id: "sidebar-tabs",
    title: "Sidebar tabs",
    description:
      "The tab row under the wordmark: Dashboard, Telemetry & Analytics, Token Control, Compute, Checks, Whiteboard, and Design. Individual tabs can still be switched off on their own below.",
    offDescription:
      "The whole tab row disappears from the sidebar. The stock sidebar navigation (New thread, projects, threads) is unaffected.",
    defaultEnabled: true,
  },
  {
    id: "telemetry-page",
    title: "Telemetry & Analytics page",
    description:
      "The Telemetry & Analytics tab: speed, traffic, errors, uptime, visitors, shipping and spend for every project, collected on T3's server and reached from the sidebar tabs, /telemetry or /analytics.",
    offDescription:
      "The Telemetry & Analytics menu entry disappears, and /telemetry and /analytics show a turned-off notice. Telemetry is still collected.",
    defaultEnabled: true,
  },
  {
    id: "hub-remote-pages",
    title: "Jon's pages on phone and other computers",
    description:
      "A phone or another browser signed in to this T3 server can load the data behind Compute and Design, read-only, through the server.",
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
    id: "checks-page",
    title: "Checks page",
    description:
      "The Checks tab: every check and test run of every project, how long each took and where the time went, with parts to pick and copy for an agent. Agents ask the same with `t3_checks`, or `checks` in a terminal.",
    offDescription:
      "The Checks menu entry disappears, and /checks shows a turned-off notice instead of the page. Runs are still collected once the page has been opened.",
    defaultEnabled: true,
  },
  {
    id: "token-control-page",
    title: "Token Control page",
    description:
      "The Token Control tab for everything tokens and agents, from T3's own records: plan limits, model burn, per-project output, bottlenecks, and trace inspection.",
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
    id: "whiteboard-page",
    title: "Whiteboard page",
    description:
      "The Whiteboard tab: boards to draw on from any device, kept as files on T3's server (`customize-whiteboards` in its data folder), where agents can read and draw on them too.",
    offDescription:
      "The Whiteboard tab disappears, and /whiteboard shows a turned-off notice. The boards stay on the server.",
    defaultEnabled: true,
  },
  {
    id: "dashboard-strip",
    title: "New-thread dashboard",
    description:
      "Under the composer of a new thread: running threads, plan limits, token burn, where agent time goes, projects, sites and workers, from T3's own records.",
    offDescription: "A new thread shows only the composer, and nothing is read for it.",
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
      "On a touch screen in a chat, swiping right from the left portion of the chat (past the browser back-edge zone) pulls open the sidebar, and swiping left on the open drawer pushes it shut. On mobile the drawer follows your finger 1:1 while swiping. Vertical scrolling, horizontal code/diff/table scrollers, text fields, composer, dialogs, popovers, previews, and terminals are never intercepted.",
    offDescription: "Touch swipes in the chat do nothing. Use the sidebar toggle button as before.",
    defaultEnabled: true,
  },
  {
    id: "run-supervisor",
    title: "Run supervisor (observation only)",
    description:
      "Logs deterministic observation facts (repeated tool polls, repeated identical command failures with no intervening edit, and long-silent commands) without steering or messaging threads. Off by default.",
    offDescription:
      "Run supervisor ignores every turn item and stops its silent-command observation sweep.",
    defaultEnabled: false,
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
  {
    id: "handoff-text",
    title: "Handoffs carry the report",
    description:
      "A helper's result is its report: a short message it writes after a tool note or background notice wakes it is added below the report instead of replacing it. The notice that a launched thread ended says whether it finished, asked a question, failed or was stopped, and includes its final message. Thread links inside text you paste reach the agent as plain links.",
    offDescription:
      "A helper's result is whatever it said last, the notice only names the thread, and every pasted thread link tells the agent you attached that thread, as in stock T3.",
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

export const JON_LABS_GUIDE =
  "Jon's Labs are Jon-custom features of this T3 fork, each individually switchable. " +
  "State lives in the server setting `jonLabsEnabled` (missing id = that feature's default). " +
  "Call `t3_jon_lab_list` for the current state and what each feature does. " +
  "Call `t3_jon_lab_set` only when the user asks to turn features on or off. " +
  "A new Jon-custom feature is not done until it has an entry in JON_LAB_FEATURES " +
  "(packages/contracts/src/jonLabs.ts), its surface checks isJonLabEnabled, and both " +
  "the Labs toggles and these tools pick it up from the catalog automatically.";
