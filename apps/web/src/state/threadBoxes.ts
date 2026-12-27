import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { serverEnvironment } from "./server";

/** The cloud box a thread runs in, or null when it runs on the server itself. */
export function useThreadBoxName(environmentId: EnvironmentId, threadId: ThreadId): string | null {
  return useAtomValue(serverEnvironment.threadBoxes({ environmentId, input: {} }), (result) => {
    const boxes = Option.getOrNull(AsyncResult.value(result));
    if (boxes === null) return null;
    const name = boxes.names[threadId];
    return name === undefined ? boxes.others : name;
  });
}
