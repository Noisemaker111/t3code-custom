// The frame every wall page shares: header, what is wrong with the data itself, a list beside the
// detail (one screen each on a phone), and a footer saying how old the numbers are.
import "../telemetry/telemetry.css";

import { ChevronLeftIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "../../../env";
import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { SidebarInset } from "../../ui/sidebar";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";

export function WallPage({
  page,
  title,
  nav,
  controls,
  onRefresh,
  notices = [],
  list,
  opened = false,
  onBack,
  footer,
  children,
}: {
  page: string;
  title: string;
  nav?: ReactNode;
  controls?: ReactNode;
  onRefresh: () => void;
  notices?: ReadonlyArray<string>;
  list?: ReactNode;
  /** On a phone: the detail is showing instead of the list. */
  opened?: boolean;
  onBack?: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const wide = useMediaQuery("lg");
  const split = list !== undefined && list !== null;
  return (
    <SidebarInset className="h-full min-h-0">
      <div
        data-page={page}
        data-wall
        className="flex min-h-0 flex-1 flex-col bg-background text-foreground"
      >
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between gap-2 border-b border-border"
        >
          <div className="flex min-w-0 items-center gap-2">
            {split && opened && !wide ? (
              <Button
                size="icon-xs"
                variant="ghost"
                className="[-webkit-app-region:no-drag]"
                aria-label="Back to the list"
                onClick={onBack}
              >
                <ChevronLeftIcon />
              </Button>
            ) : null}
            {/* A phone has no room for it beside the tabs and the controls. */}
            <span className="truncate text-sm font-semibold tracking-tight max-sm:sr-only">
              {title}
            </span>
            {nav ? <div className="[-webkit-app-region:no-drag]">{nav}</div> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            {controls}
            <Button size="icon-xs" variant="outline" aria-label="Refresh" onClick={onRefresh}>
              <RefreshCwIcon />
            </Button>
          </div>
        </WorkspacePageHeader>
        {notices.map((note) => (
          <div key={note} className="border-b border-border bg-warning-surface px-3 py-1 text-2xs">
            {note}
          </div>
        ))}
        {split ? (
          <div className="flex min-h-0 flex-1">
            {wide || !opened ? (
              <aside
                className={cn(
                  "min-h-0 w-full shrink-0 overflow-y-auto border-border",
                  wide && "w-[26rem] border-r",
                )}
              >
                {list}
              </aside>
            ) : null}
            {wide || opened ? (
              <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</div>
            ) : null}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        )}
        {footer ? (
          <div
            data-signal="freshness"
            data-filled="true"
            className="flex shrink-0 flex-wrap gap-x-3 border-t border-border px-3 py-0.5 text-3xs text-muted-foreground"
          >
            {footer}
          </div>
        ) : null}
      </div>
    </SidebarInset>
  );
}
