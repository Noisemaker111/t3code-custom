import { createFileRoute } from "@tanstack/react-router";
import { TelemetryPage } from "../components/workspace-hub/TelemetryPage";

export const Route = createFileRoute("/_chat/telemetry")({
  component: TelemetryPage,
});
