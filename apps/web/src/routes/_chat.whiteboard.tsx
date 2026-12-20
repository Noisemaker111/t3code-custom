import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/whiteboard")({
  beforeLoad: () => {
    throw redirect({ to: "/design", replace: true });
  },
  component: () => null,
});
