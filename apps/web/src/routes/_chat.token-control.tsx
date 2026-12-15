import { createFileRoute } from "@tanstack/react-router";
import { TokenControlPage } from "../components/workspace-hub/TokenControlPage";

export const Route = createFileRoute("/_chat/token-control")({
  component: TokenControlPage,
});
