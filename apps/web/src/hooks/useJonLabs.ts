import { isJonLabEnabled, type JonLabFeatureId } from "@t3tools/contracts";

import { usePrimarySettings } from "./useSettings";

/** Whether a Jon's Labs feature is on for the primary server; missing ids use their default. */
export function useJonLabEnabled(id: JonLabFeatureId): boolean {
  return usePrimarySettings((settings) => isJonLabEnabled(settings.jonLabsEnabled, id));
}
