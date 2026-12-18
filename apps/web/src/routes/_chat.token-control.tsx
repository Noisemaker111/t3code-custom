import { createFileRoute } from "@tanstack/react-router";
import { TokenControlPage } from "../components/workspace-hub/TokenControlPage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

export const Route = createFileRoute("/_chat/token-control")({
  component: () => (
    <JonLabPageGate featureId="token-control-page">
      <TokenControlPage />
    </JonLabPageGate>
  ),
});
