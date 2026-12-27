import { createFileRoute } from "@tanstack/react-router";
import { ChecksPage } from "../components/workspace-hub/ChecksPage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";
import { checksSearchFromUrl } from "../components/workspace-hub/checks/useChecks";

export const Route = createFileRoute("/_chat/checks")({
  validateSearch: checksSearchFromUrl,
  component: () => (
    <JonLabPageGate featureId="checks-page">
      <ChecksPage />
    </JonLabPageGate>
  ),
});
