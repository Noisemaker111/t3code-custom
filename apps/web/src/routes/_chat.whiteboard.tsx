import { createFileRoute } from "@tanstack/react-router";
import { WhiteboardPage } from "../components/workspace-hub/WhiteboardPage";

export const Route = createFileRoute("/_chat/whiteboard")({
  component: WhiteboardPage,
});
