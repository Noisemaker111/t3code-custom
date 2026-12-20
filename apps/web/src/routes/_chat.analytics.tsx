import { createFileRoute } from "@tanstack/react-router";
import { TelemetryAnalyticsPage } from "../components/workspace-hub/TelemetryAnalyticsPage";

export const Route = createFileRoute("/_chat/analytics")({
  component: () => <TelemetryAnalyticsPage initialTab="traffic" />,
});
