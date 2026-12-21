import { createFileRoute } from "@tanstack/react-router";
import { TelemetryAnalyticsPage } from "../components/workspace-hub/TelemetryAnalyticsPage";

export const Route = createFileRoute("/_chat/telemetry")({
  component: () => <TelemetryAnalyticsPage initialTab="projects" />,
});
