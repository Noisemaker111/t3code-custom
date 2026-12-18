import { type ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItemStatus,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

export type SubagentRobotBrand =
  | "google"
  | "claude"
  | "openai"
  | "ember"
  | "grok"
  | "glm"
  | "violet"
  | "neutral";

export type SubagentRobotPose = "running" | "waiting" | "sleeping" | "failed";

export interface SubagentRobotBrandInput {
  readonly model?: string | null | undefined;
  readonly executedModel?: string | null | undefined;
  readonly modelSelection?: { readonly model?: string | null | undefined } | null | undefined;
  readonly driver?: string | null | undefined;
  readonly providerDisplayName?: string | null | undefined;
  readonly fallbackModel?: string | null | undefined;
  readonly fallbackDriver?: string | null | undefined;
}

export interface SubagentRobotDockItem {
  readonly key: string;
  readonly title: string;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly pose: SubagentRobotPose;
  readonly brand: SubagentRobotBrand;
  readonly active: boolean;
  readonly needsAttention: "approval" | "user_input" | null;
  readonly model: string | null;
  readonly executedModel: string | null;
  readonly modelSelection: ThreadSubagentOverviewRow["subagent"] extends infer S
    ? S extends { readonly modelSelection?: infer M }
      ? M
      : undefined
    : undefined;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly driver: ProviderDriverKind | null;
  readonly origin: "provider_native" | "app_owned";
  readonly childThreadId: ThreadId | null;
  readonly remoteChild: NonNullable<ThreadSubagentOverviewRow["subagent"]>["remoteChild"];
  readonly childShell: ThreadSubagentOverviewRow["childShell"];
  readonly stopTarget: ThreadSubagentOverviewRow["stopTarget"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly progress: string | null;
  readonly result: string | null;
  readonly orderMs: number;
}

export const MAX_VISIBLE_SUBAGENT_ROBOTS = 10;

function normalizeCandidate(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed || trimmed === "auto" || trimmed === "default") return null;
  return trimmed;
}

function matchModelBrand(raw: string): SubagentRobotBrand | null {
  if (/(?:^|[/:\-_\s])(ember|muse)(?:$|[/:\-_\s.0-9])/u.test(raw) || raw.includes("ember")) {
    return "ember";
  }
  if (/(claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b|\bfable\b)/u.test(raw)) {
    return "claude";
  }
  if (/(gemini|google|gemma|\bpalm\b)/u.test(raw)) {
    return "google";
  }
  if (
    /(openai|codex|\bgpt\b|gpt-|gpt\d|(?:^|[/:])o[134](?:$|[-.:/])|\bastra\b|\bsol\b|\bterra\b|\bluna\b)/u.test(
      raw,
    )
  ) {
    return "openai";
  }
  if (/(grok|xai|x-ai)/u.test(raw)) {
    return "grok";
  }
  if (/(\bglm\b|glm-|zhipu)/u.test(raw)) {
    return "glm";
  }
  if (/(qwen|deepseek|savant|llama|mistral|aion)/u.test(raw)) {
    return "violet";
  }
  return null;
}

function matchDriverBrand(raw: string): SubagentRobotBrand | null {
  if (raw === "muse") return "ember";
  if (raw === "claudeagent" || raw.includes("claude") || raw.includes("anthropic")) return "claude";
  if (raw === "antigravity" || raw.includes("google") || raw.includes("gemini")) return "google";
  if (raw === "codex" || raw.includes("openai")) return "openai";
  if (raw === "grok" || raw.includes("grok")) return "grok";
  return null;
}

/**
 * Resolves the robot chassis color family from model first (so Claude running through
 * Antigravity or OpenRouter still renders orange, and Ember on OpenCode still renders rainbow),
 * then falls back to provider driver / parent model.
 */
export function resolveSubagentRobotBrand(input: SubagentRobotBrandInput): SubagentRobotBrand {
  const modelCandidates = [
    input.executedModel,
    input.modelSelection?.model,
    input.model,
    input.fallbackModel,
  ];
  for (const candidate of modelCandidates) {
    const normalized = normalizeCandidate(candidate);
    if (normalized === null) continue;
    const brand = matchModelBrand(normalized);
    if (brand !== null) return brand;
  }

  const driverCandidates = [input.driver, input.providerDisplayName, input.fallbackDriver];
  for (const candidate of driverCandidates) {
    const normalized = normalizeCandidate(candidate);
    if (normalized === null) continue;
    const brand = matchDriverBrand(normalized);
    if (brand !== null) return brand;
  }

  return "neutral";
}

export function resolveSubagentRobotPose(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly parked?: boolean | undefined;
  readonly needsAttention?: "approval" | "user_input" | null | undefined;
}): SubagentRobotPose {
  if (input.needsAttention) return "waiting";
  if (input.status === "waiting" || input.status === "pending") return "waiting";
  if (input.status === "idle" && input.parked === true) return "waiting";
  if (input.status === "running") return "running";
  if (input.status === "failed") return "failed";
  return "sleeping";
}

function toOrderMs(startedAt: DateTime.Utc | null | undefined, fallbackMs: number): number {
  if (startedAt) return DateTime.toEpochMillis(startedAt);
  return fallbackMs;
}

export function deriveSubagentRobotDockItems(input: {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  readonly pendingSubagentTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagentRequests: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly parentModel?: string | null | undefined;
  readonly parentDriver?: ProviderDriverKind | null | undefined;
  readonly parentProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly maxVisible?: number | undefined;
  readonly resolve?: MessageResolver | undefined;
}): {
  readonly items: ReadonlyArray<SubagentRobotDockItem>;
  readonly overflowCount: number;
  readonly totalCount: number;
} {
  const resolve = input.resolve ?? mSource;
  const fallbackSubagentTitle = resolve(msg("Subagent"));
  const maxVisible = input.maxVisible ?? MAX_VISIBLE_SUBAGENT_ROBOTS;
  const providersById = new Map(
    (input.providers ?? []).map((provider) => [provider.instanceId, provider]),
  );

  const directRows = input.rows.filter((row) => row.depth === 0);
  const activeRunId = input.projection
    ? (resolveActiveThreadRun(input.projection)?.id ?? null)
    : null;

  // Collect active rows and the runId(s) of the currently running wave.
  const activeWaveRunIds = new Set<string>();
  let hasAnyActive = false;

  for (const row of directRows) {
    const attention =
      row.childThreadId !== null ? (input.subagentRequests?.get(row.childThreadId) ?? null) : null;
    if (row.active || row.subtreeActive || attention !== null) {
      hasAnyActive = true;
      const runId = row.rawSubagent?.runId ?? row.subagent?.runId ?? null;
      if (runId !== null) activeWaveRunIds.add(runId);
    }
  }
  for (const task of input.pendingSubagentTasks) {
    if (task.kind === "subagent") {
      hasAnyActive = true;
      if (activeRunId !== null) activeWaveRunIds.add(activeRunId);
    }
  }

  // Only show the robot dock while a wave is actively in flight; never linger completed subagents
  // once the wave settles or from earlier turns/days.
  if (!hasAnyActive) {
    return { items: [], overflowCount: 0, totalCount: 0 };
  }
  if (activeRunId !== null) activeWaveRunIds.add(activeRunId);

  const selectedRows = directRows.filter((row) => {
    const attention =
      row.childThreadId !== null ? (input.subagentRequests?.get(row.childThreadId) ?? null) : null;
    if (row.active || row.subtreeActive || attention !== null) return true;
    const runId = row.rawSubagent?.runId ?? row.subagent?.runId ?? null;
    return runId !== null && activeWaveRunIds.has(runId);
  });

  const items: SubagentRobotDockItem[] = [];
  const coveredChildThreads = new Set<ThreadId>();
  const coveredSubagentIds = new Set<string>();

  for (const row of selectedRows) {
    if (row.childThreadId !== null) coveredChildThreads.add(row.childThreadId);
    if (row.subagent?.id) coveredSubagentIds.add(row.subagent.id);
    if (row.rawSubagent?.id) coveredSubagentIds.add(row.rawSubagent.id);

    const sub = row.subagent;
    const shell = row.childShell;
    const remote = sub?.remoteChild;
    const needsAttention =
      row.childThreadId !== null ? (input.subagentRequests?.get(row.childThreadId) ?? null) : null;
    const modelSelection = sub?.modelSelection ?? shell?.modelSelection;
    const providerInstanceId =
      modelSelection?.instanceId ??
      sub?.providerInstanceId ??
      input.parentProviderInstanceId ??
      null;
    const provider =
      providerInstanceId !== null ? providersById.get(providerInstanceId) : undefined;
    const driver = provider?.driver ?? sub?.driver ?? input.parentDriver ?? null;
    const executedModel = sub?.executedModel ?? null;
    const model = modelSelection?.model ?? sub?.model ?? null;
    const origin = sub?.origin ?? "app_owned";
    const title =
      sub?.title?.trim() ||
      shell?.title?.trim() ||
      sub?.prompt?.trim().split("\n")[0]?.trim() ||
      fallbackSubagentTitle;

    items.push({
      key: row.key,
      title,
      status: row.status,
      pose: resolveSubagentRobotPose({
        status: row.status,
        parked: sub?.parked,
        needsAttention,
      }),
      brand: resolveSubagentRobotBrand({
        executedModel,
        modelSelection,
        model,
        driver,
        providerDisplayName: provider?.displayName,
        fallbackModel: origin === "provider_native" ? input.parentModel : undefined,
        fallbackDriver: origin === "provider_native" ? input.parentDriver : undefined,
      }),
      active: row.active || isOrchestrationV2WorkActive(row.status),
      needsAttention,
      model,
      executedModel,
      modelSelection,
      providerInstanceId,
      driver,
      origin,
      childThreadId: row.childThreadId,
      remoteChild: remote,
      childShell: shell,
      stopTarget: row.stopTarget,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      progress: sub?.progress ?? null,
      result: sub?.result ?? null,
      orderMs: toOrderMs(row.startedAt, row.sortTimeMs),
    });
  }

  // Pick up any active pending subagent task that hasn't projected into overview.rows yet.
  for (const task of input.pendingSubagentTasks) {
    if (task.kind !== "subagent") continue;
    if (task.childThreadId && coveredChildThreads.has(task.childThreadId)) continue;
    const itemKey = task.nativeItemId ?? task.taskId;
    const turnItem = input.turnItems.findLast((candidate) =>
      task.itemId === undefined
        ? candidate.id === itemKey ||
          candidate.nativeItemRef?.nativeId === itemKey ||
          (candidate.type === "subagent" && candidate.subagentId === task.taskId)
        : candidate.id === task.itemId,
    );
    const subagentItem = turnItem?.type === "subagent" ? turnItem : undefined;
    if (subagentItem && coveredSubagentIds.has(subagentItem.subagentId)) continue;
    const childThreadId = task.childThreadId ?? subagentItem?.childThreadId ?? null;
    if (childThreadId && coveredChildThreads.has(childThreadId)) continue;

    const projectedSubagent = subagentItem
      ? input.projection?.subagents.find((candidate) => candidate.id === subagentItem.subagentId)
      : undefined;
    const status: OrchestrationV2TurnItemStatus = subagentItem?.status ?? "running";
    const providerInstanceId =
      projectedSubagent?.modelSelection?.instanceId ??
      projectedSubagent?.providerInstanceId ??
      subagentItem?.providerInstanceId ??
      task.providerInstanceId ??
      input.parentProviderInstanceId ??
      null;
    const provider =
      providerInstanceId !== null ? providersById.get(providerInstanceId) : undefined;
    const driver =
      provider?.driver ??
      projectedSubagent?.driver ??
      subagentItem?.driver ??
      input.parentDriver ??
      null;
    const origin = projectedSubagent?.origin ?? subagentItem?.origin ?? "provider_native";
    const needsAttention = task.needsUserAction
      ? "user_input"
      : childThreadId !== null
        ? (input.subagentRequests?.get(childThreadId) ?? null)
        : null;
    const model = projectedSubagent?.modelSelection?.model ?? projectedSubagent?.model ?? null;
    const executedModel = projectedSubagent?.executedModel ?? null;

    items.push({
      key: `pending:${task.taskId}`,
      title: subagentItem?.title?.trim() || task.description?.trim() || fallbackSubagentTitle,
      status,
      pose: resolveSubagentRobotPose({ status, needsAttention }),
      brand: resolveSubagentRobotBrand({
        executedModel,
        model,
        modelSelection: projectedSubagent?.modelSelection,
        driver,
        providerDisplayName: provider?.displayName,
        fallbackModel: input.parentModel,
        fallbackDriver: input.parentDriver,
      }),
      active: isOrchestrationV2WorkActive(status),
      needsAttention,
      model,
      executedModel,
      modelSelection: projectedSubagent?.modelSelection,
      providerInstanceId,
      driver,
      origin,
      childThreadId,
      remoteChild: subagentItem?.remoteChild,
      childShell: null,
      stopTarget: null,
      startedAt: subagentItem?.startedAt ?? null,
      completedAt: subagentItem?.completedAt ?? null,
      progress: subagentItem?.progress ?? null,
      result: subagentItem?.result ?? null,
      orderMs: toOrderMs(subagentItem?.startedAt, Date.now()),
    });
  }

  // Keep stable slot order by spawn time so a robot stays in place as it transitions to sleep.
  const ordered = items.toSorted(
    (left, right) => left.orderMs - right.orderMs || left.key.localeCompare(right.key),
  );
  if (ordered.length <= maxVisible) {
    return { items: ordered, overflowCount: 0, totalCount: ordered.length };
  }

  // When capped, prioritize attention > active > most recently spawned, then restore slot order.
  const priorityRank = (item: SubagentRobotDockItem) =>
    item.needsAttention ? 3 : item.active ? 2 : 1;
  const kept = ordered
    .toSorted(
      (left, right) =>
        priorityRank(right) - priorityRank(left) ||
        right.orderMs - left.orderMs ||
        left.key.localeCompare(right.key),
    )
    .slice(0, maxVisible)
    .toSorted((left, right) => left.orderMs - right.orderMs || left.key.localeCompare(right.key));

  return {
    items: kept,
    overflowCount: ordered.length - kept.length,
    totalCount: ordered.length,
  };
}
