import { createFileRoute } from "@tanstack/react-router";

import { PapercutsPage } from "../components/papercuts/PapercutsPage";

export const Route = createFileRoute("/_chat/papercuts")({
  component: PapercutsPage,
});
