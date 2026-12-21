import { useAtomValue } from "@effect/atom-react";
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { useJonLabEnabled } from "~/hooks/useJonLabs";
import { safeReloadWindow } from "~/lib/reloadSnapshot";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { useCheckProviderUpdates, useProviderUpdates } from "../ProviderUpdatesAction";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { hubPost } from "../workspace-hub/hubApi";
import { hubUpgradeStore } from "./hubUpgradeStore";
import {
  runningUpgrade,
  upgradeOutcome,
  type HubNightlyResult,
  type HubUpgradeJob,
  type HubUpgradeKind,
} from "./sidebarUpgrade.logic";

/** A small up arrow in the icon's lower-right corner, shared by the build icons. */
function UpgradeArrow() {
  return (
    <g className="text-success">
      <circle cx="18" cy="18" r="5.25" fill="var(--sidebar)" stroke="none" />
      <path d="M18 21v-6M15.5 17.5 18 15l2.5 2.5" stroke="currentColor" />
    </g>
  );
}

function BackendUpgradeIcon() {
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

function FrontendUpgradeIcon() {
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
      <path d="M12.5 16.5H4a1.5 1.5 0 0 1-1.5-1.5V4.5A1.5 1.5 0 0 1 4 3h15a1.5 1.5 0 0 1 1.5 1.5v6.5" />
      <path d="M7.5 21h4.5M10 16.5V21" />
      {/* Flower on the screen. */}
      <g className="text-destructive" strokeWidth="1.5">
        <circle cx="11.5" cy="7.75" r="1.1" fill="currentColor" stroke="none" />
        <path
          d="M11.5 6.65a1.5 1.5 0 1 1 1.3-2.25 1.5 1.5 0 1 1 .7 2.7 1.5 1.5 0 1 1-2 1.9 1.5 1.5 0 1 1-2-1.9 1.5 1.5 0 1 1 .7-2.7 1.5 1.5 0 0 1 1.3 2.25"
          stroke="currentColor"
        />
      </g>
      <path d="M11.5 8.9v3" strokeWidth="1.5" className="text-success" />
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
  const navigate = useNavigate();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const status = useSyncExternalStore(hubUpgradeStore.subscribe, hubUpgradeStore.getSnapshot);
  const [startingNightly, setStartingNightly] = useState(false);
  const [updatingProviders, setUpdatingProviders] = useState(false);
  const providerUpdates = useProviderUpdates();
  const checkProviderUpdates = useCheckProviderUpdates();
  const running = runningUpgrade(status);

  const toastFailure = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  const onBuildFinished = (job: HubUpgradeJob) => {
    const outcome = upgradeOutcome(job);
    if (outcome === "reload") void safeReloadWindow();
    else if (outcome === "restarting") {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Backend installed`,
          description: gt`T3 restarts in a few seconds.`,
        }),
      );
    } else if (outcome === "failed") {
      toastFailure(
        job.kind === "frontend" ? gt`Frontend upgrade failed` : gt`Backend upgrade failed`,
        job.message,
      );
    }
  };

  const startBuild = async (kind: HubUpgradeKind) => {
    if (kind === "backend") {
      const approved = await requestConfirmDialog(
        gt`Build and install the newest backend, then restart T3? Running threads stop for the restart and pick up again after it.`,
      );
      if (approved === false) return;
    }
    try {
      const res = await hubUpgradeStore.start(kind, onBuildFinished);
      if (!res.started) toastFailure(gt`Another upgrade is running`, res.job.message);
    } catch (error) {
      toastFailure(gt`Customize hub unreachable`, errorText(error));
    }
  };

  const startNightly = async () => {
    if (startingNightly) return;
    setStartingNightly(true);
    try {
      const res = await hubPost<HubNightlyResult>("/api/t3/upgrade/nightly", {});
      if (!res.ok || !res.threadId) {
        toastFailure(
          gt`Could not start the nightly merge`,
          res.error ?? gt`No thread was created.`,
        );
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Merging the T3 nightly`,
          description: gt`An agent is bringing upstream's latest changes into your fork.`,
        }),
      );
      if (environmentId) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: ThreadId.make(res.threadId) },
        });
      }
    } catch (error) {
      toastFailure(gt`Customize hub unreachable`, errorText(error));
    } finally {
      setStartingNightly(false);
    }
  };

  // The server refreshes provider versions on its own, so known updates install in one
  // click. With none known, check now; any found show as a dot on the button.
  const updateProviders = async () => {
    if (updatingProviders) return;
    setUpdatingProviders(true);
    try {
      if (providerUpdates.machines.length > 0) {
        await providerUpdates.updateAll();
        return;
      }
      await checkProviderUpdates();
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Checked for provider updates`,
          description: gt`If any were found, the Providers button shows a dot. Click it again to install them.`,
        }),
      );
    } finally {
      setUpdatingProviders(false);
    }
  };

  const providerCount = providerUpdates.machines.reduce(
    (total, machine) => total + machine.candidates.length,
    0,
  );

  return (
    <SidebarMenu data-sidebar-upgrade-buttons className="flex-row items-center">
      <UpgradeButton
        label={gt`Upgrade backend`}
        busyLabel={running?.kind === "backend" ? running.message : gt`Upgrading backend…`}
        busy={running?.kind === "backend"}
        disabled={running !== null}
        onClick={() => void startBuild("backend")}
      >
        <BackendUpgradeIcon />
      </UpgradeButton>
      <UpgradeButton
        label={gt`Upgrade frontend`}
        busyLabel={running?.kind === "frontend" ? running.message : gt`Upgrading frontend…`}
        busy={running?.kind === "frontend"}
        disabled={running !== null}
        onClick={() => void startBuild("frontend")}
      >
        <FrontendUpgradeIcon />
      </UpgradeButton>
      <UpgradeButton
        label={gt`Merge the latest T3 nightly into your fork`}
        busyLabel={gt`Starting the nightly merge…`}
        busy={startingNightly}
        disabled={startingNightly}
        onClick={() => void startNightly()}
      >
        <NightlyMergeIcon />
      </UpgradeButton>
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
