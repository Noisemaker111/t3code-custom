import { DEFAULT_MEMORY_MODEL_SELECTION, type ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";

import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import type { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsRow,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type Targets = ReturnType<typeof useTextGenerationTargets>;

/** The small model that recalls and saves `memo` notes: on or off, and which model. */
export function SemanticMemoryRows(props: {
  environmentId: Parameters<typeof ProviderModelPicker>[0]["environmentId"];
  providers: Targets["providers"];
  instanceEntries: Targets["entries"];
  hasServerTargets: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const selection = settings.semanticMemoryModelSelection ?? DEFAULT_MEMORY_MODEL_SELECTION;
  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["semanticMemory"]}
        {...setting("semantic-memory")}
        description={gt`A small model gives each turn the saved notes it needs, and saves what finished turns find out. Uses the memo tool on the server.`}
        control={
          <ScopedSwitch
            settingKeys={["semanticMemory"]}
            checked={settings.semanticMemory}
            onCheckedChange={(checked) => updateSettings({ semanticMemory: Boolean(checked) })}
            aria-label={gt`Memory`}
          />
        }
      />
      {settings.semanticMemory ? (
        <SettingsRow
          serverScoped
          settingKeys={["semanticMemoryModelSelection"]}
          {...setting("semantic-memory-model")}
          description={gt`Runs on every turn, so pick a small, fast one.`}
          resetAction={
            props.hasServerTargets &&
            settings.semanticMemoryModelSelection !==
              DEFAULT_UNIFIED_SETTINGS.semanticMemoryModelSelection ? (
              <SettingResetButton
                ariaLabel={gt`Reset memory model to default`}
                onClick={() => updateSettings({ semanticMemoryModelSelection: null })}
              />
            ) : null
          }
          control={
            !props.hasServerTargets ? (
              <span className="text-sm text-muted-foreground">
                <T>Connect an environment to choose its memory model.</T>
              </span>
            ) : (
              <ProviderModelPicker
                environmentId={props.environmentId}
                activeInstanceId={selection.instanceId}
                model={selection.model}
                lockedProvider={null}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                instanceEntries={props.instanceEntries}
                modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                  settings,
                  props.providers,
                  selection.instanceId,
                  selection.model,
                )}
                onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) =>
                  updateSettings({
                    semanticMemoryModelSelection: createModelSelection(instanceId, model),
                  })
                }
              />
            )
          }
        />
      ) : null}
    </>
  );
}
