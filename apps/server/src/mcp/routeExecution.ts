// OpenCode reports main-agent models on usage even when the turn has no model field.
export function observedRouteModel(
  turn:
    | {
        readonly model?: string | undefined;
        readonly turnTokenUsage?:
          | {
              readonly models?: readonly string[] | undefined;
              readonly usageScope: string;
              readonly usageStatus: string;
              readonly localCommand?: boolean | undefined;
            }
          | undefined;
      }
    | undefined,
): string | undefined {
  const usage = turn?.turnTokenUsage;
  if (usage?.localCommand) return undefined;
  if (usage?.usageScope !== "main_agent" || usage.usageStatus !== "complete") {
    return turn?.model;
  }
  const models = new Set(usage.models);
  if (turn?.model) models.add(turn.model);
  return models.size === 1 ? models.values().next().value : undefined;
}
