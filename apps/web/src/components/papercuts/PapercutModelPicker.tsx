import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";

/** A model and effort picker over one environment's providers. */
export function PapercutModelPicker({
  environmentId,
  selection,
  label,
  placeholder,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection | null;
  readonly label: string;
  readonly placeholder: string;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const instanceId = selection?.instanceId ?? entries[0]?.instanceId;
  if (instanceId === undefined) return null;
  const model = selection?.model ?? "";
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          instanceId,
          model,
        )}
        isComposerOwned={false}
        triggerAriaLabel={label}
        {...(selection === null ? { triggerLabel: placeholder } : {})}
        onInstanceModelChange={(nextInstance, nextModel) =>
          onChange(createModelSelection(nextInstance, nextModel))
        }
      />
      {selection && entry ? (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={model}
          modelOptions={selection.options ?? []}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(selection.options)}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(instanceId, model, options))
          }
        />
      ) : null}
    </div>
  );
}
