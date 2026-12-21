import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES));
// Fork default: the sidebar footer holds the upgrade buttons, so Pull requests and Issues
// start hidden. Settings > Sidebar navigation brings them back.
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = ["pullRequests", "issues"];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
}
