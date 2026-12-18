import { useAtomValue } from "@effect/atom-react";

import { subscribeAtomChanges } from "../rpc/atomRegistry";
import {
  environmentThemeDefinitionsAtom,
  storePublishedEnvironmentThemes,
  type ThemeDefinition,
} from "../themePalette";
import { refreshTheme } from "./useTheme";
import { useJonLabEnabled } from "./useJonLabs";

export function useEnvironmentThemeDefinitions(): ReadonlyArray<ThemeDefinition> {
  const definitions = useAtomValue(environmentThemeDefinitionsAtom);
  const festiveThemesEnabled = useJonLabEnabled("festive-themes");
  return festiveThemesEnabled ? definitions : [];
}

/**
 * The palette is painted from a snapshot taken when the theme last changed, so new colors
 * only land if the active theme is re-applied.
 */
export function startEnvironmentThemeRepaint(): () => void {
  return subscribeAtomChanges(environmentThemeDefinitionsAtom, (definitions) => {
    storePublishedEnvironmentThemes(definitions);
    refreshTheme({ preservePreview: true });
  });
}
