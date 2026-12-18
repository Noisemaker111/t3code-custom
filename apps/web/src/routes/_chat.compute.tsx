import { createFileRoute } from "@tanstack/react-router";
import { ComputePage } from "../components/workspace-hub/ComputePage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

export const Route = createFileRoute("/_chat/compute")({
  component: () => (
    <JonLabPageGate featureId="compute-page">
      <ComputePage />
    </JonLabPageGate>
  ),
});
