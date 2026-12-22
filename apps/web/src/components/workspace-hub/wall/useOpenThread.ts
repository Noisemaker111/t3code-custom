// Jumping from a row on a wall page to the thread behind it.
import { useNavigate } from "@tanstack/react-router";

import { usePrimaryEnvironmentId } from "../../../state/environments";

export function useOpenThread(): (threadId: string | null | undefined) => void {
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  return (threadId) => {
    if (!environmentId || !threadId) return;
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };
}
