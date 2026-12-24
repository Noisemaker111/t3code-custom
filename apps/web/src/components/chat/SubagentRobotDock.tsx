import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { deriveThreadSubagentsOverview } from "@t3tools/client-runtime/state/thread-subagents";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type NodeId,
  type OrchestrationProjectShell,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useHiddenThreadKeys, useProjects } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import {
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
  type PanelSubagentStopTarget,
} from "./threadSubagentsPanel.logic";
import {
  deriveSubagentRobotDockItems,
  type SubagentRobotDockItem,
} from "./subagentRobotDock.logic";
import { SubagentRobotSvg } from "./SubagentRobotSvg";

function SubagentRobotChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly item: SubagentRobotDockItem;
  readonly index: number;
  readonly parentThread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  readonly parentProject:
    | Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
    | undefined;
  readonly projects: ReadonlyArray<
    Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
  >;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly stopping: boolean;
  readonly stopTarget: PanelSubagentStopTarget | null;
  readonly onOpenSubagentsPanel: () => void;
  readonly onStop: (target: PanelSubagentStopTarget) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { item } = props;
  const displayTitle = formatSubagentDisplayTitle(item.title);
  const provider =
    item.providerInstanceId !== null
      ? props.providers?.find((candidate) => candidate.instanceId === item.providerInstanceId)
      : undefined;
  const childProject = item.childShell
    ? props.projects.find((project) => project.id === item.childShell?.projectId)
    : undefined;
  const elapsed = (
    <AgentElapsed
      agent={toSubagentElapsedInput({
        status: item.status,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
      })}
      compact
    />
  );
  // Left-clicking a robot always opens its conversation in the right panel, never changing the main panel.
  const openInRightPanel = () => {
    setOpen(false);
    const panels = useRightPanelStore.getState();
    if (item.childThreadId !== null) {
      panels.openThread(props.threadRef, item.childThreadId);
    } else if (item.remoteChild !== undefined) {
      panels.openLinkedThread(props.threadRef, {
        viaEnvironmentId: props.threadRef.environmentId,
        environmentId: item.remoteChild.environmentId,
        threadId: item.remoteChild.threadId,
        label: item.remoteChild.label,
        title: displayTitle,
      });
    } else {
      props.onOpenSubagentsPanel();
    }
  };

  const canOpenThread = item.childThreadId !== null || item.remoteChild !== undefined;
  const poseDescription =
    item.pose === "running"
      ? gt({ context: "subagent status" })`running`
      : item.pose === "waiting"
        ? gt({ context: "subagent status" })`waiting`
        : item.pose === "failed"
          ? gt({ context: "subagent status" })`failed`
          : gt({ context: "subagent status" })`done`;

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (details.reason === "trigger-press") return;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={110}
        closeDelay={170}
        render={
          <button
            type="button"
            data-subagent-robot={item.key}
            data-subagent-robot-brand={item.brand}
            data-subagent-robot-pose={item.pose}
            aria-label={gt`${{ title: displayTitle }} (${{ status: poseDescription }})`}
            className={cn(
              "pointer-events-auto group/robot relative flex shrink-0 cursor-pointer items-end border-0 bg-transparent p-0 outline-none",
              "transition-[transform,opacity] duration-150 ease-out hover:-translate-y-1 focus-visible:-translate-y-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 focus-visible:rounded-md",
              item.pose === "sleeping" ? "opacity-85 hover:opacity-100" : "opacity-100",
            )}
            onClick={openInRightPanel}
          />
        }
      >
        <SubagentRobotSvg
          brand={item.brand}
          pose={item.pose}
          needsAttention={item.needsAttention}
          grooveDelaySeconds={-((props.index % 4) * 0.25)}
        />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="end"
        sideOffset={8}
        tooltipStyle
        padding="compact"
        className="max-w-80 text-left whitespace-normal"
      >
        <div className="flex flex-col gap-1.5">
          {item.providerInstanceId !== null ? (
            <SubagentTooltipContent
              title={displayTitle}
              model={item.executedModel ?? item.model}
              providerInstanceId={item.providerInstanceId}
              origin={item.origin}
              modelSelection={item.modelSelection}
              provider={provider}
              providers={props.providers}
              driver={item.driver ?? undefined}
              elapsed={elapsed}
              parentThread={props.parentThread}
              childThread={item.childShell ?? undefined}
              parentProject={props.parentProject}
              childProject={childProject}
              status={item.status}
              progress={item.progress}
              result={item.result}
            />
          ) : (
            <div className="px-1 py-1 text-xs">
              <div className="truncate font-medium text-foreground">{displayTitle}</div>
              <div className="mt-1 flex items-center justify-between gap-3 text-muted-foreground">
                <span className="capitalize">{poseDescription}</span>
                {elapsed}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between gap-3 border-t border-border/60 px-1 pt-1.5 text-2xs text-muted-foreground">
            <InlineButton
              tone={item.needsAttention ? "default" : "muted"}
              onClick={openInRightPanel}
            >
              {item.needsAttention === "approval" ? (
                <T>Open approval</T>
              ) : item.needsAttention === "user_input" ? (
                <T>Open question</T>
              ) : canOpenThread ? (
                <T>Open subagent</T>
              ) : (
                <T>Open subagents panel</T>
              )}
            </InlineButton>
            {props.stopTarget !== null ? (
              <InlineButton
                tone="muted"
                disabled={props.stopping}
                onClick={() => {
                  const target = props.stopTarget;
                  if (target) props.onStop(target);
                }}
              >
                {props.stopping ? <T>Stopping...</T> : <T context="verb, stops a subagent">Stop</T>}
              </InlineButton>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SubagentRobotDock(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  readonly parentThread: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "worktreePath" | "modelSelection"
  > | null;
  readonly parentDriver: ProviderDriverKind | null;
  readonly childSubagentShells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly pendingSubagentTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly reopenedRemoteTasks: ReadonlySet<NodeId>;
  readonly subagentRequests: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  readonly className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = props.threadRef;
  const providersByEnvironment = useEnvironmentProviders();
  const providers = providersByEnvironment.get(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const allProjects = useProjects();
  const projects = allProjects.filter((project) => project.environmentId === environmentId);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);

  const overview = deriveThreadSubagentsOverview({
    currentThreadId: threadId,
    projection: props.projection,
    shells: props.childSubagentShells,
    reopenedRemoteTaskIds: props.reopenedRemoteTasks,
    isThreadHidden: (targetId) => hiddenKeys.has(threadKey({ environmentId, threadId: targetId })),
    resolve: m,
  });

  const { items, overflowCount } = deriveSubagentRobotDockItems({
    rows: overview.rows,
    projection: props.projection,
    pendingSubagentTasks: props.pendingSubagentTasks,
    turnItems: props.turnItems,
    subagentRequests: props.subagentRequests,
    providers,
    parentModel: props.parentThread?.modelSelection?.model ?? null,
    parentDriver: props.parentDriver,
    parentProviderInstanceId: props.parentThread?.modelSelection?.instanceId ?? null,
    resolve: m,
  });

  if (items.length === 0) return null;

  const parentProject = props.parentThread
    ? projects.find((project) => project.id === props.parentThread?.projectId)
    : undefined;

  const openSubagentsPanel = () => {
    useRightPanelStore.getState().open(props.threadRef, "subagents");
  };

  const stopTarget = async (key: string, target: PanelSubagentStopTarget) => {
    if (stoppingKey !== null) return;
    setStoppingKey(key);
    const result =
      target.kind === "workflow"
        ? await stopWorkflowCommand({ environmentId, input: target.input })
        : await interruptTurn({ environmentId, input: target.input });
    setStoppingKey(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          target.kind === "workflow" ? gt`Could not stop workflow` : gt`Could not stop subagent`,
      });
    }
  };

  return (
    <div
      data-subagent-robot-dock="true"
      aria-label={gt`Subagents`}
      className={cn(
        "pointer-events-none relative z-0 -mb-1.5 flex items-end justify-end gap-1 pr-4 select-none [clip-path:inset(-12px_-12px_6px_-12px)]",
        props.className,
      )}
    >
      {overflowCount > 0 ? (
        <button
          type="button"
          data-subagent-robot-overflow="true"
          aria-label={gt`Show ${{ count: overflowCount }} more subagents`}
          onClick={openSubagentsPanel}
          className="pointer-events-auto mb-3 inline-flex h-5 cursor-pointer items-center rounded-full border border-border/70 bg-card/85 px-2 text-2xs font-medium tabular-nums text-muted-foreground backdrop-blur-xs transition-colors hover:border-border hover:text-foreground"
        >
          +{overflowCount}
        </button>
      ) : null}
      {items.map((item, index) => {
        const stop = resolvePanelSubagentStopTarget({
          subagent: overview.rows.find((row) => row.key === item.key)?.rawSubagent ?? null,
          childThreadId: item.childThreadId,
          childThread: item.childShell,
          active: item.active,
          canOperate,
          canOperateWorkflow,
        });
        return (
          <SubagentRobotChip
            key={item.key}
            threadRef={props.threadRef}
            item={item}
            index={index}
            parentThread={props.parentThread ?? undefined}
            parentProject={parentProject}
            projects={projects}
            providers={providers}
            stopping={stoppingKey === item.key}
            stopTarget={stop}
            onOpenSubagentsPanel={openSubagentsPanel}
            onStop={(target) => void stopTarget(item.key, target)}
          />
        );
      })}
    </div>
  );
}
