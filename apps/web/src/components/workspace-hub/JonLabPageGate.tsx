import { jonLabFeatureById, type JonLabFeatureId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";

import { useJonLabEnabled } from "../../hooks/useJonLabs";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";

/** Renders `children` unless the Jon Lab feature is off, then a turned-off notice. */
export function JonLabPageGate({
  featureId,
  children,
}: {
  readonly featureId: JonLabFeatureId;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const enabled = useJonLabEnabled(featureId);
  if (enabled) return <>{children}</>;
  const feature = jonLabFeatureById(featureId);
  return (
    <Empty className="min-h-dvh">
      <EmptyHeader>
        <EmptyTitle>{gt`${feature.title} is turned off`}</EmptyTitle>
        <EmptyDescription>
          {feature.offDescription}{" "}
          <Link to="/settings/labs" className="underline underline-offset-2">
            <T>Settings → Labs → Jon&apos;s Labs</T>
          </Link>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
