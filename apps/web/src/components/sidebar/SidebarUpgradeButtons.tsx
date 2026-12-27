import { useAtomValue } from "@effect/atom-react";
import { ProviderDriverKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useJonLabEnabled } from "~/hooks/useJonLabs";
import { safeReloadWindow } from "~/lib/reloadSnapshot";
import { useProjects } from "~/state/entities";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { useCheckProviderUpdates, useProviderUpdates } from "../ProviderUpdatesAction";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { selfUpgradeStore } from "./selfUpgradeStore";

/** The project whose chats work on this fork. */
const T3_PROJECT = "T3 Code";
const NIGHTLY_MERGE = `Bring the latest upstream T3 Code (upstream/main from pingdotgg/t3code) into our fork's trunk, feat/workspace-tabs.

- Fetch upstream and merge upstream/main. Keep our customizations where they conflict, unless upstream fixed the same problem better.
- Run the repo's fast checks (vp run check:changed) and fix what the merge broke.
- Land it on trunk through a pull request.
- Do not release or restart T3: I do that with the Upgrade T3 button.
- Tell me in plain English what came in and anything you had to decide in a conflict.`;

/** A small up arrow in the icon's lower-right corner, shared by the build icons. */
function UpgradeArrow() {
  return (
    <g className="text-success">
      <circle cx="18" cy="18" r="5.25" fill="var(--sidebar)" stroke="none" />
      <path d="M18 21v-6M15.5 17.5 18 15l2.5 2.5" stroke="currentColor" />
    </g>
  );
}

function UpgradeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="2.5" y="3" width="16" height="6.5" rx="1.75" />
      <path d="M2.5 13.5a1.75 1.75 0 0 1 1.75-1.75h7.5M4.25 21a1.75 1.75 0 0 1-1.75-1.75v-3" />
      <path d="M6 6.25h.01M6 16.75h.01" />
      <UpgradeArrow />
    </svg>
  );
}

function NightlyMergeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {/* Our trunk with upstream's nightly merging into it. */}
      <circle cx="6" cy="19" r="2.25" />
      <path d="M6 16.75V3" />
      <path d="M17.5 13.5c0 3-2.5 4-6 4H8.25" />
      <path d="m10.5 15 -2.25 2.5 2.25 2.5" />
      {/* Crescent moon: the nightly. */}
      <path
        d="M20.5 8.25a4 4 0 1 1-4.75-4.75 3.25 3.25 0 0 0 4.75 4.75Z"
        className="text-warning"
        stroke="currentColor"
        fill="currentColor"
        fillOpacity="0.25"
      />
    </svg>
  );
}

function ProvidersClusterIcon() {
  const logo = (driver: string, name: string, position: string) => (
    <ProviderInstanceIcon
      driverKind={ProviderDriverKind.make(driver)}
      displayName={name}
      showBadge={false}
      className={cn("absolute size-3", position)}
      iconClassName="size-3"
    />
  );
  return (
    <span aria-hidden className="relative inline-block size-5">
      {logo("claudeAgent", "Claude", "top-0 left-0")}
      {logo("codex", "Codex", "top-0 right-0")}
      {logo("opencode", "OpenCode", "bottom-0 left-1/2 -translate-x-1/2")}
    </span>
  );
}

function UpgradeButton(props: {
  label: string;
  busyLabel: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const label = props.busy ? props.busyLabel : props.label;
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            aria-busy={props.busy}
            disabled={props.disabled}
            onClick={props.onClick}
            size="icon"
            className="relative [&_svg]:size-4.5"
          >
            {props.busy ? <Spinner className="size-4" /> : props.children}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SidebarUpgradeButtons() {
  const enabled = useJonLabEnabled("upgrade-buttons");
  if (!enabled) return null;
  return <SidebarUpgradeRow />;
}

function SidebarUpgradeRow() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const status = useSyncExternalStore(selfUpgradeStore.subscribe, selfUpgradeStore.getSnapshot);
  const handleNewThread = useNewThreadHandler();
  const t3Project = useProjects().find(
    (p) => p.title === T3_PROJECT && p.environmentId === environmentId && !p.archivedAt,
  );
  const [updatingProviders, setUpdatingProviders] = useState(false);
  const providerUpdates = useProviderUpdates();
  const checkProviderUpdates = useCheckProviderUpdates();
  const running = status?.job?.state === "running" ? status.job : null;

  const toastFailure = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  const startUpgrade = async () => {
    const approved = await requestConfirmDialog(
      gt`Upgrade T3 to the newest build? T3 restarts; running threads stop and pick up again after it.`,
    );
    if (approved === false) return;
    try {
      const started = await selfUpgradeStore.start(({ job }, upgraded) => {
        // The server restarted on the new build; the page has to load it.
        if (upgraded) void safeReloadWindow();
        else if (job?.state === "ok")
          toastManager.add(stackedThreadToast({ type: "info", title: job.message }));
        else toastFailure(gt`T3 upgrade failed`, job?.message ?? "");
      });
      if (!started) toastFailure(gt`An upgrade is already running`, running?.message ?? "");
    } catch (error) {
      toastFailure(gt`The upgrade could not start`, errorText(error));
    }
  };

  const openNightlyMerge = () => {
    if (t3Project)
      void handleNewThread(
        { environmentId: t3Project.environmentId, projectId: t3Project.id },
        { prompt: NIGHTLY_MERGE },
      );
  };

  // The server refreshes provider versions on its own, so known updates install in one
  // click. With none known, check now; any found show as a dot on the button.
  const updateProviders = async () => {
    if (updatingProviders) return;
    setUpdatingProviders(true);
    const installKnown = providerUpdates.machines.length > 0;
    await (installKnown ? providerUpdates.updateAll() : checkProviderUpdates()).finally(() =>
      setUpdatingProviders(false),
    );
    if (installKnown) return;
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`Checked for provider updates`,
        description: gt`If any were found, the Providers button shows a dot. Click it again to install them.`,
      }),
    );
  };

  const providerCount = providerUpdates.machines.reduce(
    (total, machine) => total + machine.candidates.length,
    0,
  );

  return (
    <SidebarMenu data-sidebar-upgrade-buttons className="flex-row items-center">
      {status?.revision ? (
        <UpgradeButton
          label={gt`Upgrade T3`}
          busyLabel={running?.message ?? gt`Upgrading T3…`}
          busy={running !== null}
          disabled={running !== null}
          onClick={() => void startUpgrade()}
        >
          <UpgradeIcon />
        </UpgradeButton>
      ) : null}
      {t3Project ? (
        <UpgradeButton
          label={gt`New chat to merge the latest T3 nightly into your fork`}
          busyLabel=""
          busy={false}
          disabled={false}
          onClick={openNightlyMerge}
        >
          <NightlyMergeIcon />
        </UpgradeButton>
      ) : null}
      <UpgradeButton
        label={
          providerCount > 0
            ? gt`Update providers (${{ count: providerCount }} available)`
            : gt`Update Codex, Claude and OpenCode`
        }
        busyLabel={gt`Updating providers…`}
        busy={updatingProviders}
        disabled={updatingProviders}
        onClick={() => void updateProviders()}
      >
        <ProvidersClusterIcon />
        {providerCount > 0 ? (
          <span
            aria-hidden
            className="absolute top-1 right-1.5 size-2 rounded-full bg-success ring-2 ring-sidebar"
          />
        ) : null}
      </UpgradeButton>
    </SidebarMenu>
  );
}
