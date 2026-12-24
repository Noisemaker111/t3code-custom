import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Memory, thread review and the local model behind both. */
export function ThreadReviewRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const toggle = (
    key: "semanticMemory" | "threadReview" | "papercutAutoIssues",
    label: string,
  ) => (
    <ScopedSwitch
      settingKeys={[key]}
      checked={settings[key]}
      onCheckedChange={(checked) => updateSettings({ [key]: Boolean(checked) })}
      aria-label={label}
    />
  );
  const text = (
    key: "backgroundModel" | "backgroundModelEndpoint",
    label: string,
    placeholder: string,
  ) => ({
    resetAction:
      settings[key] !== DEFAULT_UNIFIED_SETTINGS[key] ? (
        <SettingResetButton
          ariaLabel={label}
          onClick={() => updateSettings({ [key]: DEFAULT_UNIFIED_SETTINGS[key] })}
        />
      ) : null,
    control: (
      <DraftInput
        size="sm"
        className="w-full sm:w-72"
        value={settings[key]}
        onCommit={(next) => updateSettings({ [key]: next })}
        placeholder={placeholder}
        spellCheck={false}
        aria-label={label}
      />
    ),
  });
  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["semanticMemory"]}
        {...setting("semantic-memory")}
        description={gt`Each turn gets the saved notes it needs, and thread review saves new ones. Uses the memo tool on the server.`}
        control={toggle("semanticMemory", gt`Memory`)}
      />
      <SettingsRow
        serverScoped
        settingKeys={["threadReview"]}
        {...setting("thread-review")}
        description={gt`When a thread settles, is archived or is compacted, a free model sorts the new work into memories, papercuts, stale docs and issues, with the background model.`}
        control={toggle("threadReview", gt`Thread review`)}
      />
      <SettingsRow
        serverScoped
        settingKeys={["backgroundModel"]}
        {...setting("background-model")}
        description={gt`The model name sent to the endpoint, for memory recall and thread review.`}
        {...text("backgroundModel", gt`Background model`, "local")}
      />
      <SettingsRow
        serverScoped
        settingKeys={["backgroundModelEndpoint"]}
        {...setting("background-model-endpoint")}
        description={gt`An OpenAI-compatible server on your own machine, such as llama-server with a small unquantized model. No key is sent.`}
        {...text(
          "backgroundModelEndpoint",
          gt`Background model endpoint`,
          "http://127.0.0.1:8088/v1",
        )}
      />
      <SettingsRow
        serverScoped
        settingKeys={["papercutAutoIssues"]}
        {...setting("papercut-auto-issues")}
        description={gt`File a GitHub issue for each new issue card without asking.`}
        control={toggle("papercutAutoIssues", gt`Create issues automatically`)}
      />
    </>
  );
}
