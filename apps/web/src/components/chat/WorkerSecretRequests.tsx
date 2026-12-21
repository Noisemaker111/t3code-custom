import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { OrchestrationV2ThreadShell, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadProjection } from "~/state/entities";

import { InlineButton } from "../ui/button";
import { SecretRequestCard } from "./SecretRequestCard";

/** A worker's card only the user can answer; link cards stay in their own thread. */
const asksUserOnly = (shell: OrchestrationV2ThreadShell) =>
  shell.pendingRuntimeRequest?.userOnly === true &&
  shell.pendingRuntimeRequest.kind === "user_input";

/**
 * Secret cards that this thread's workers, at any depth, are waiting on. The user reads the thread
 * that sent the work, not the worker, so the card is answered here. Each card is the worker's own
 * and answers into the worker's thread, which keeps the value bound to the worker's project.
 */
export function WorkerSecretRequests(props: {
  readonly threadRef: ScopedThreadRef;
  readonly descendants: ReadonlyArray<OrchestrationV2ThreadShell>;
}) {
  const asking = props.descendants.filter(asksUserOnly);
  if (asking.length === 0) return null;
  return (
    <div
      data-worker-secret-requests="true"
      className="mx-auto flex w-full flex-col gap-2 px-4 pb-2"
    >
      {asking.map((worker) => (
        <WorkerSecretRequest key={worker.id} threadRef={props.threadRef} worker={worker} />
      ))}
    </div>
  );
}

function WorkerSecretRequest(props: {
  readonly threadRef: ScopedThreadRef;
  readonly worker: OrchestrationV2ThreadShell;
}) {
  const gt = useGT();
  const { environmentId } = props.threadRef;
  // Subscribes only while the worker waits on the user, so idle workers cost nothing.
  const detail = useQuietThreadProjection({ environmentId, threadId: props.worker.id });
  const pending = (detail?.projection.turnItems ?? []).filter(
    (item): item is SecretRequestItem =>
      item.type === "secret_request" && item.secretStatus === "pending",
  );
  if (pending.length === 0) return null;
  const title = formatSubagentDisplayTitle(props.worker.title);
  return (
    <div data-worker-secret-request={props.worker.id} className="flex flex-col gap-1">
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <span className="truncate">{gt`Asked by ${{ title }}`}</span>
        <InlineButton
          onClick={() => useRightPanelStore.getState().openThread(props.threadRef, props.worker.id)}
        >
          {gt`Open`}
        </InlineButton>
      </div>
      {pending.map((item) => (
        <SecretRequestCard
          key={item.id}
          environmentId={environmentId}
          item={item}
          visibility="local"
        />
      ))}
    </div>
  );
}
