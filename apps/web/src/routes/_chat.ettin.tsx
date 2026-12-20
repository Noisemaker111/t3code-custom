import { createFileRoute } from "@tanstack/react-router";
import { EttinPage } from "../components/workspace-hub/EttinPage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

export const Route = createFileRoute("/_chat/ettin")({
  component: () => (
    <JonLabPageGate featureId="ettin-page">
      <EttinPage />
    </JonLabPageGate>
  ),
});
