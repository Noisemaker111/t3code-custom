import { createFileRoute } from "@tanstack/react-router";
import { WhiteboardPage } from "../components/workspace-hub/WhiteboardPage";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

export const Route = createFileRoute("/_chat/whiteboard")({
  component: () => (
    <JonLabPageGate featureId="whiteboard-page">
      <WhiteboardPage />
    </JonLabPageGate>
  ),
});
