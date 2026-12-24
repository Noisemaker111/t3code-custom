import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { mergePapercuts } from "./papercuts.logic";

const papercutListsAtom = environmentAtomList("web-papercuts", (environmentId) =>
  serverEnvironment.papercutsLive({ environmentId, input: {} }),
);

/** The live cards of every connected environment that watches for them. */
export function usePapercuts() {
  const { environments } = useEnvironments();
  const watching = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.papercuts === true,
  );
  const environmentIds: ReadonlyArray<EnvironmentId> = watching.map(
    (environment) => environment.environmentId,
  );
  const results = useAtomValue(papercutListsAtom(environmentIdsKey(environmentIds)));
  const snapshots = results.map((result) => AsyncResult.getOrElse(result, () => null));
  const papercuts = mergePapercuts(
    snapshots.flatMap((snapshot, index) =>
      snapshot === null ? [] : [{ environmentId: environmentIds[index]!, cards: snapshot.cards }],
    ),
  );
  const errors = snapshots.flatMap((snapshot, index) =>
    snapshot?.watcherError ? [`${watching[index]!.label}: ${snapshot.watcherError}`] : [],
  );
  const classifier = snapshots.find((snapshot) => snapshot?.classifier)?.classifier ?? null;
  return { environments: watching, papercuts, errors, classifier };
}
