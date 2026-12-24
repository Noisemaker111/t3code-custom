import type {
  OrchestratorMcpThreadBackgroundTask,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  Project,
} from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * Drops what an agent almost never needs from list and read results, which HQ agents fetch all
 * day. Only agents in a thread get this: linked machines, the CLI and outside clients decode every
 * field. An absent field here means null, false, empty or the default.
 */
export const wantsCompact = (
  scope: Pick<McpInvocationScope, "thread">,
  input: { readonly verbose?: boolean | undefined },
) => scope.thread !== undefined && input.verbose !== true;

const TASK_DESCRIPTION_MAX_CHARS = 80;
const PROMPT_PREVIEW_CHARS = 200;

/** Without the keys holding null, undefined, false or an empty list. */
const pruned = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([, field]) =>
        field !== null &&
        field !== undefined &&
        field !== false &&
        !(Array.isArray(field) && field.length === 0),
    ),
  ) as T;

const briefTasks = (tasks: ReadonlyArray<OrchestratorMcpThreadBackgroundTask> | undefined) =>
  tasks?.map((task) =>
    task.description === undefined || task.description.length <= TASK_DESCRIPTION_MAX_CHARS
      ? task
      : // Code points, so a cut never leaves half an emoji.
        {
          ...task,
          description: `${Array.from(task.description).slice(0, TASK_DESCRIPTION_MAX_CHARS).join("")}…`,
        },
  );

interface NoisyThread {
  readonly runtimeMode?: string | undefined;
  readonly interactionMode?: string | undefined;
  readonly pullRequestCount?: number | undefined;
  readonly openPullRequestCount?: number | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<OrchestratorMcpThreadBackgroundTask> | undefined;
}

const compactThread = <T extends NoisyThread>(thread: T, noise: ReadonlyArray<string>): T =>
  pruned(
    Object.fromEntries(
      Object.entries({
        ...thread,
        pendingBackgroundTasks: briefTasks(thread.pendingBackgroundTasks),
      }).filter(
        ([key, field]) =>
          !noise.includes(key) &&
          !(key === "runtimeMode" && field === "full-access") &&
          !(key === "interactionMode" && field === "default") &&
          !((key === "pullRequestCount" || key === "openPullRequestCount") && field === 0),
      ),
    ) as T,
  );

export const compactThreadList = (
  result: OrchestratorMcpThreadListResult,
): OrchestratorMcpThreadListResult => ({
  ...result,
  threads: result.threads.map((thread) =>
    compactThread(thread, ["createdBy", "creationSource", "createdAt", "itemCount", "latestRunId"]),
  ),
});

export const compactThreadRead = (
  input: OrchestratorMcpThreadReadInput,
  result: OrchestratorMcpThreadReadResult,
): OrchestratorMcpThreadReadResult => {
  // The thread's first message, on a newest read that also has something newer to show.
  const trimPrompt =
    input.itemId === undefined &&
    input.afterPosition === undefined &&
    input.maxCharsPerItem === undefined &&
    result.earlierPosition == null &&
    (result.items.length > 1 || result.latestActivity !== undefined);
  let trimmed = false;
  const items = result.items.map((item, index) => {
    const {
      creationSource: _source,
      createdBy,
      sourceThreadId,
      visibility,
      messageId: _messageId,
      ...rest
    } = item;
    const compact = pruned({
      ...rest,
      // Who wrote a user message is the one authorship an agent acts on.
      ...(item.type === "user_message" ? { createdBy } : {}),
      ...(sourceThreadId === result.thread.threadId ? {} : { sourceThreadId }),
      ...(visibility === "local" ? {} : { visibility }),
    });
    const text = item.text;
    if (
      !trimPrompt ||
      index !== 0 ||
      item.type !== "user_message" ||
      text == null ||
      text.length <= PROMPT_PREVIEW_CHARS
    ) {
      return { ...compact, text, textTruncated: item.textTruncated };
    }
    trimmed = true;
    const last = text.charCodeAt(PROMPT_PREVIEW_CHARS - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? PROMPT_PREVIEW_CHARS - 1 : PROMPT_PREVIEW_CHARS;
    return { ...compact, text: text.slice(0, end), textTruncated: true, nextTextOffset: end };
  });
  return {
    ...result,
    thread: compactThread(result.thread, [
      "createdBy",
      "creationSource",
      "createdAt",
      "titleRegeneration",
      "lastTitleRegeneration",
    ]),
    items,
    ...(trimmed
      ? {
          note: "Some items are cut off (`textTruncated`). For the rest, read again with that `itemId` and `textOffset=nextTextOffset`.",
        }
      : {}),
  };
};

type ProjectPage = {
  readonly projects: ReadonlyArray<
    Partial<Omit<Project, "repositoryIdentity">> &
      Pick<Project, "id" | "title" | "workspaceRoot" | "updatedAt"> & {
        readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
      }
  >;
  readonly nextCursor: number | null;
};

export const compactProjectList = <T extends ProjectPage>(page: T): T => ({
  ...page,
  projects: page.projects.map((project) =>
    pruned({
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity
        ? { canonicalKey: project.repositoryIdentity.canonicalKey }
        : null,
      defaultModelSelection: project.defaultModelSelection,
      trackedFolders: project.trackedFolders,
      archivedAt: project.archivedAt,
      deletedAt: project.deletedAt,
      updatedAt: project.updatedAt,
    }),
  ),
});
