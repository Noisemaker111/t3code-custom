import { useAtomValue } from "@effect/atom-react";
import { useSyncLayout } from "@legendapp/list/react";
import { Link } from "@tanstack/react-router";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleStopIcon,
  ExternalLinkIcon,
  XIcon,
} from "lucide-react";
import { memo, use, useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuerySelector } from "../../state/query";
import { useTurnItemDetail } from "../../state/queries";
import ChatMarkdown from "../ChatMarkdown";
import { T3Wordmark } from "../T3Wordmark";
import { Spinner } from "../ui/spinner";
import { extractAgentHandoffData, type AgentHandoffStatus } from "./agentHandoff.logic";
import { MESSAGE_HEADING_LEVEL, TimelineRowTimestamp } from "./TimelineRowParts";
import { TimelineRowCtx, type TimelineWorkEntry } from "./timelineRowContext";

const NO_TARGET_ENVIRONMENT = Atom.make(null);
const readThreadTitles = (result: AsyncResult.AsyncResult<Record<ThreadId, string>, unknown>) =>
  AsyncResult.getOrElse(result, () => null);

function useResolvedThreadTarget(
  targetRef: ScopedThreadRef | null,
  fallbackTitle: string | null,
  sourceEnvironmentId: EnvironmentId,
  canNavigate: boolean,
) {
  const remote = targetRef !== null && targetRef.environmentId !== sourceEnvironmentId;
  const connectionPhase = useAtomValue(
    canNavigate && remote
      ? environmentPresentations.presentationAtom(targetRef.environmentId)
      : NO_TARGET_ENVIRONMENT,
    (environment) => environment?.connection.phase ?? null,
  );
  const connected = connectionPhase === "connected";
  const shell = useQuietThreadShell(canNavigate ? targetRef : null);
  const titles = useEnvironmentQuerySelector(
    canNavigate && targetRef && shell === null && (!remote || connected)
      ? orchestrationEnvironment.threadTitles({
          environmentId: targetRef.environmentId,
          input: { threadIds: [targetRef.threadId] },
        })
      : null,
    readThreadTitles,
  );
  const lookedUpTitle = targetRef ? titles?.[targetRef.threadId] : undefined;
  const title =
    shell?.title.trim() ||
    (typeof lookedUpTitle === "string" ? lookedUpTitle.trim() : "") ||
    fallbackTitle;
  const links = useLinkedEnvironments(
    canNavigate && remote && !connected ? sourceEnvironmentId : null,
    canNavigate && remote && !connected ? targetRef.environmentId : undefined,
  );
  if (targetRef === null) {
    return {
      title,
      linkTo: null as null | {
        readonly linked: boolean;
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
      },
    };
  }
  const useLinkedRoute = remote && (connectionPhase === null || links.has(targetRef.environmentId));
  return {
    title,
    linkTo: canNavigate
      ? {
          linked: useLinkedRoute,
          environmentId: targetRef.environmentId,
          threadId: targetRef.threadId,
        }
      : null,
  };
}

export interface AgentHandoffCardProps {
  readonly "data-v2-item-type"?: string | undefined;
  readonly "data-work-entry-id"?: string | undefined;
  readonly "data-agent-handoff"?: string | undefined;
  readonly icon: ReactNode;
  readonly verb: string;
  readonly targetName: ReactNode;
  readonly status: AgentHandoffStatus;
  readonly statusNote?: string | null | undefined;
  readonly trailingMeta?: ReactNode;
  readonly openAction?: ReactNode;
  readonly promptLabel?: string | undefined;
  readonly prompt?: string | null | undefined;
  readonly replyLabel?: string | undefined;
  readonly reply?: string | null | undefined;
  readonly expanded: boolean;
  readonly canExpand: boolean;
  readonly loadingDetail?: boolean | undefined;
  readonly detailError?: string | null | undefined;
  readonly onToggleExpand: () => void;
  readonly markdownCwd?: string | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
}

export function AgentHandoffCard(props: AgentHandoffCardProps) {
  const gt = useGT();
  const failed = props.status === "failed";
  const running = props.status === "running" || props.status === "queued";
  const stopped = props.status === "stopped";
  const hasPrompt = Boolean(props.prompt?.trim());
  const hasReply = Boolean(props.reply?.trim());
  const expandable = props.canExpand || hasPrompt || hasReply;

  const statusText = running
    ? props.status === "queued"
      ? gt`Queued`
      : gt`Running`
    : failed
      ? gt`Failed`
      : stopped
        ? gt`Stopped`
        : null;

  const statusIcon = failed ? (
    <XIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
  ) : running ? (
    <Spinner size="sm" tone="muted" aria-label={statusText ?? gt`Running`} />
  ) : stopped ? (
    <CircleStopIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  ) : (
    <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
  );

  const Chevron = props.expanded ? ChevronDownIcon : ChevronRightIcon;

  return (
    <div
      data-v2-item-type={props["data-v2-item-type"]}
      data-work-entry-id={props["data-work-entry-id"]}
      data-agent-handoff={props["data-agent-handoff"] ?? "true"}
      className="my-0.5 min-w-0 w-full"
    >
      <div
        onClick={(event) => {
          if (!expandable) return;
          if (event.target instanceof Element && event.target.closest("a, button")) return;
          props.onToggleExpand();
        }}
        className={cn(
          "flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors",
          expandable && "cursor-pointer hover:bg-muted/40 hover:text-foreground",
        )}
      >
        {expandable ? (
          <button
            type="button"
            aria-expanded={props.expanded}
            aria-label={props.expanded ? gt`Collapse details` : gt`Expand details`}
            onClick={props.onToggleExpand}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Chevron aria-hidden className="size-3.5 shrink-0" />
            {statusIcon}
          </button>
        ) : (
          <span className="inline-flex shrink-0 items-center">{statusIcon}</span>
        )}
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
          <span className="shrink-0 font-medium text-muted-foreground">{props.verb}</span>
          <span className="min-w-0 truncate font-medium text-foreground">{props.targetName}</span>
          {props.statusNote ? (
            <span className="shrink-0 text-muted-foreground">· {props.statusNote}</span>
          ) : null}
          {statusText ? (
            <span
              className={cn(
                "shrink-0 font-medium",
                failed ? "text-destructive" : running ? "text-info" : "text-muted-foreground",
              )}
            >
              · {statusText}
            </span>
          ) : null}
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {props.trailingMeta}
          {props.openAction}
        </div>
      </div>

      {props.expanded ? (
        <div
          className={cn(
            "ms-5 mt-1 min-w-0 rounded-md border border-border/55 border-s-2 bg-muted/20 px-3 py-2 text-sm",
            failed
              ? "border-s-destructive/80"
              : running
                ? "border-s-info/80"
                : "border-s-foreground/25",
          )}
        >
          {hasPrompt ? (
            <div className="min-w-0">
              <div className="mb-0.5 text-xs font-medium text-muted-foreground">
                {props.promptLabel ?? gt`Prompt`}
              </div>
              <div className="min-w-0 select-text whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-foreground/90">
                {props.prompt}
              </div>
            </div>
          ) : null}

          {hasReply ? (
            <div className={cn("min-w-0", hasPrompt && "mt-2 border-t border-border/45 pt-2")}>
              <div
                className={cn(
                  "mb-0.5 text-xs font-medium",
                  failed ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {props.replyLabel ?? gt`Reply`}
              </div>
              <div className="min-w-0 select-text wrap-anywhere text-sm leading-relaxed text-foreground/90">
                <ChatMarkdown
                  text={props.reply!}
                  cwd={props.markdownCwd}
                  threadRef={props.threadRef ?? undefined}
                  headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  lineBreaks
                />
              </div>
            </div>
          ) : null}

          {props.loadingDetail ? (
            <p className="mt-1.5 text-xs text-muted-foreground italic">
              <T>Loading full text…</T>
            </p>
          ) : null}
          {props.detailError ? (
            <p className="mt-1.5 text-xs text-destructive">{props.detailError}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export const AgentHandoffWorkRow = memo(function AgentHandoffWorkRow({
  workEntry,
}: {
  readonly workEntry: TimelineWorkEntry;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const syncLayout = useSyncLayout();

  const projected: OrchestrationV2ProjectedTurnItem | undefined = workEntry.projectedItem;
  const wireItem = projected?.item ?? workEntry.structuredPayload;
  const fetchesDetail =
    expanded && projected !== undefined && turnItemNeedsDetailFetch(projected.item);
  const detailQuery = useTurnItemDetail(
    fetchesDetail && projected !== undefined
      ? {
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision: turnItemDetailRevision(projected.item),
        }
      : null,
    ctx.turnItemSource?.detail,
  );

  const fetchedItem = detailQuery.data?.item;
  const effectiveItem =
    fetchedItem && wireItem && fetchedItem.type === wireItem.type ? fetchedItem : wireItem;

  const data = effectiveItem
    ? extractAgentHandoffData(effectiveItem, ctx.activeThreadEnvironmentId)
    : null;

  const target = useResolvedThreadTarget(
    data?.targetRef ?? null,
    data?.targetName ?? null,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );

  if (!data || !effectiveItem) return null;

  const displayName =
    target.title ??
    (data.targetRef ? data.targetRef.threadId : null) ??
    (data.kind === "notification"
      ? gt`Launched thread`
      : data.kind === "subagent-tool" || data.kind === "delegate"
        ? gt`Subagent`
        : gt`Agent thread`);

  const targetNode =
    target.linkTo !== null ? (
      target.linkTo.linked ? (
        <Link
          to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
          params={{
            viaEnvironmentId: ctx.activeThreadEnvironmentId,
            linkedEnvironmentId: target.linkTo.environmentId,
            linkedThreadId: target.linkTo.threadId,
          }}
          className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {displayName}
        </Link>
      ) : (
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: target.linkTo.environmentId,
            threadId: target.linkTo.threadId,
          }}
          className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {displayName}
        </Link>
      )
    ) : (
      displayName
    );

  const openAction =
    target.linkTo !== null ? (
      target.linkTo.linked ? (
        <Link
          to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
          params={{
            viaEnvironmentId: ctx.activeThreadEnvironmentId,
            linkedEnvironmentId: target.linkTo.environmentId,
            linkedThreadId: target.linkTo.threadId,
          }}
          aria-label={gt`Open ${{ title: displayName }}`}
          className="inline-flex items-center gap-0.5 rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <T>Open</T>
          <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
        </Link>
      ) : (
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: target.linkTo.environmentId,
            threadId: target.linkTo.threadId,
          }}
          aria-label={gt`Open ${{ title: displayName }}`}
          className="inline-flex items-center gap-0.5 rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <T>Open</T>
          <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
        </Link>
      )
    ) : null;

  const canExpand =
    Boolean(data.prompt?.trim()) ||
    Boolean(data.reply?.trim()) ||
    data.mayHaveMorePrompt ||
    data.mayHaveMoreReply ||
    expanded;

  const isBotIcon =
    data.kind === "subagent-tool" || data.kind === "delegate" || data.kind === "message";

  return (
    <AgentHandoffCard
      data-v2-item-type={effectiveItem.type}
      data-work-entry-id={workEntry.id}
      data-agent-handoff={data.kind}
      icon={
        isBotIcon ? (
          <BotIcon aria-hidden className="size-4 text-icon-muted" />
        ) : (
          <T3Wordmark aria-hidden className="size-4 text-icon-muted" />
        )
      }
      verb={data.verb}
      targetName={targetNode}
      status={data.status}
      statusNote={data.statusNote}
      trailingMeta={
        <TimelineRowTimestamp
          createdAt={workEntry.createdAt}
          timestampFormat={ctx.timestampFormat}
          alwaysVisible
        />
      }
      openAction={openAction}
      promptLabel={data.promptLabel}
      prompt={data.prompt}
      replyLabel={data.replyLabel}
      reply={data.reply}
      expanded={expanded}
      canExpand={canExpand}
      loadingDetail={fetchesDetail && fetchedItem === undefined && detailQuery.isPending}
      detailError={fetchesDetail && fetchedItem === undefined ? detailQuery.error : null}
      onToggleExpand={() => {
        setExpanded((value) => !value);
        syncLayout();
      }}
      markdownCwd={ctx.markdownCwd}
      threadRef={ctx.threadRef}
    />
  );
});
