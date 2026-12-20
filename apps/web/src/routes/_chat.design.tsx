import { createFileRoute } from "@tanstack/react-router";
import { DesignPage } from "../components/workspace-hub/DesignPage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

export const Route = createFileRoute("/_chat/design")({
  component: () => (
    <JonLabPageGate featureId="design-page">
      <DesignPage />
    </JonLabPageGate>
  ),
});
