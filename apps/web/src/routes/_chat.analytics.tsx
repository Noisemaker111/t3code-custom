import { createFileRoute } from "@tanstack/react-router";
import { AnalyticsPage } from "../components/workspace-hub/AnalyticsPage";

export const Route = createFileRoute("/_chat/analytics")({
  component: AnalyticsPage,
});
