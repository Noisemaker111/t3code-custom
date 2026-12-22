import { createFileRoute } from "@tanstack/react-router";
import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";
import { TelemetryAnalyticsPage } from "../components/workspace-hub/TelemetryAnalyticsPage";

export const Route = createFileRoute("/_chat/telemetry")({
  component: () => (
    <JonLabPageGate featureId="telemetry-page">
      <TelemetryAnalyticsPage />
    </JonLabPageGate>
  ),
});
