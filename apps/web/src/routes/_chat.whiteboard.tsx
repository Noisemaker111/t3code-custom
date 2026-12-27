import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { JonLabPageGate } from "../components/workspace-hub/JonLabPageGate";

// The drawing library is large, so it loads only when the page is opened.
const WhiteboardPage = lazy(() => import("../components/workspace-hub/WhiteboardPage"));

export const Route = createFileRoute("/_chat/whiteboard")({
  component: () => (
    <JonLabPageGate featureId="whiteboard-page">
      <Suspense fallback={null}>
        <WhiteboardPage />
      </Suspense>
    </JonLabPageGate>
  ),
});
