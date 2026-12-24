import type {
  EnvironmentId,
  ModelSelection,
  PapercutStatus,
  ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import { WrenchIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { PapercutCardView } from "./PapercutCardView";
import { PapercutModelPicker } from "./PapercutModelPicker";
import { countByStatus, selectedByEnvironment, type EnvironmentPapercut } from "./papercuts.logic";
import { usePapercuts } from "./usePapercuts";

const STATUSES: ReadonlyArray<readonly [PapercutStatus, string]> = [
  ["open", "Open"],
  ["fixing", "Fixing"],
  ["fixed", "Fixed"],
  ["dismissed", "Dismissed"],
];

const failureToast = (title: string, description: string) =>
  toastManager.add({ type: "error", title, description });

export function PapercutsPage() {
  const { environments, papercuts, errors } = usePapercuts();
  const primaryId = usePrimaryEnvironmentId();
  // The pickers list one environment's providers; a choice is saved to all of them.
  const anchorId =
    environments.find((environment) => environment.environmentId === primaryId)?.environmentId ??
    environments[0]?.environmentId;
  const [status, setStatus] = useState<PapercutStatus>("open");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const counts = countByStatus(papercuts);
  const shown = papercuts.filter((papercut) => papercut.card.status === status);
  const batch = selectedByEnvironment(papercuts, selected);
  const batchSize = [...batch.values()].reduce((sum, group) => sum + group.length, 0);
  const settingsOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.settings;
  const fixModel = anchorId ? (settingsOf(anchorId)?.papercutFixModel ?? null) : null;
  const watcherModel = anchorId ? (settingsOf(anchorId)?.papercutWatcherModel ?? null) : null;

  const threads = useThreadShells();
  const threadTitle = (environmentId: EnvironmentId, threadId: ThreadId) =>
    threads.find((thread) => thread.environmentId === environmentId && thread.id === threadId)
      ?.title;

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "papercut settings update",
  });
  const update = useAtomCommand(serverEnvironment.updatePapercut, { label: "papercut update" });
  const fix = useAtomCommand(serverEnvironment.fixPapercuts, { label: "papercut fix" });
  const saveEverywhere = (patch: ServerSettingsPatch) => {
    for (const { environmentId } of environments) {
      void updateSettings({ environmentId, input: { patch } });
    }
  };

  const launch = async (
    groups: ReadonlyMap<EnvironmentId, ReadonlyArray<EnvironmentPapercut>>,
    model: ModelSelection,
    prompt?: string,
  ) => {
    setBusy(true);
    await Promise.all(
      [...groups].map(async ([environmentId, group]) => {
        // An environment connected after the model was chosen does not have it yet.
        const saved = await updateSettings({
          environmentId,
          input: { patch: { papercutFixModel: model } },
        });
        if (saved._tag === "Failure") return;
        const result = await fix({
          environmentId,
          input: {
            items: group.map(({ card }) => ({
              id: card.id,
              ...(prompt === undefined ? {} : { fixPrompt: prompt }),
            })),
          },
        });
        if (result._tag === "Failure") return;
        for (const launched of result.value.results) {
          if (launched.error !== null) failureToast("Fix not started", launched.error);
        }
      }),
    );
    setSelected(new Set());
    setBusy(false);
  };

  return (
    <SidebarInset className="h-full min-h-0">
      <div data-page="papercuts" className="flex min-h-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between gap-2 border-b border-border"
        >
          <span className="truncate text-sm font-semibold">Papercuts</span>
          <Button
            size="xs"
            className="[-webkit-app-region:no-drag]"
            disabled={busy || batchSize === 0 || fixModel === null}
            onClick={() => {
              if (fixModel) void launch(batch, fixModel);
            }}
          >
            <WrenchIcon />
            Fix Selected ({batchSize})
          </Button>
        </WorkspacePageHeader>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-3 py-2">
          <ToggleGroup
            size="xs"
            variant="outline"
            value={[status]}
            onValueChange={(value) => {
              const next = STATUSES.find(([id]) => id === value[0]);
              if (next) setStatus(next[0]);
            }}
          >
            {STATUSES.map(([id, label]) => (
              <Toggle key={id} value={id}>
                {label} {counts[id]}
              </Toggle>
            ))}
          </ToggleGroup>
          {anchorId ? (
            <>
              <PapercutModelPicker
                environmentId={anchorId}
                label="Fix model"
                placeholder="Choose a model"
                selection={fixModel}
                onChange={(papercutFixModel) => saveEverywhere({ papercutFixModel })}
              />
              <PapercutModelPicker
                environmentId={anchorId}
                label="Watcher"
                placeholder="Text generation model"
                selection={watcherModel}
                onChange={(papercutWatcherModel) => saveEverywhere({ papercutWatcherModel })}
              />
            </>
          ) : null}
        </div>
        {errors.map((error) => (
          <div key={error} className="border-b border-border bg-warning-surface px-3 py-1 text-xs">
            The watcher could not read a turn. {error}
          </div>
        ))}
        <div className="min-h-0 flex-1 overflow-y-auto p-3 scrollbar-gutter-both">
          {shown.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              {environments.length === 0
                ? "No connected environment watches for papercuts yet."
                : status === "open"
                  ? "No open papercuts. Cards appear when a turn hits a failure worth fixing."
                  : "Nothing here."}
            </p>
          ) : (
            <div className="mx-auto flex max-w-3xl flex-col gap-2">
              {shown.map((papercut) => (
                <PapercutCardView
                  key={papercut.key}
                  papercut={papercut}
                  threadTitle={threadTitle}
                  busy={busy}
                  canFix={fixModel !== null}
                  selected={selected.has(papercut.key)}
                  onSelect={(value) =>
                    setSelected((current) => {
                      const next = new Set(current);
                      if (value) next.add(papercut.key);
                      else next.delete(papercut.key);
                      return next;
                    })
                  }
                  onFix={(prompt) => {
                    if (fixModel) {
                      void launch(
                        new Map([[papercut.environmentId, [papercut]]]),
                        fixModel,
                        prompt,
                      );
                    }
                  }}
                  onStatus={(next) =>
                    void update({
                      environmentId: papercut.environmentId,
                      input: { id: papercut.card.id, status: next },
                    })
                  }
                  onPrompt={(fixPrompt) =>
                    void update({
                      environmentId: papercut.environmentId,
                      input: { id: papercut.card.id, fixPrompt },
                    })
                  }
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
