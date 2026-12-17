import { createFileRoute } from "@tanstack/react-router";
import { ComputePage } from "../components/workspace-hub/ComputePage";

export const Route = createFileRoute("/_chat/compute")({
  component: ComputePage,
});
