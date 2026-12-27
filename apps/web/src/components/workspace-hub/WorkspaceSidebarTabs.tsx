import {
  ActivityIcon,
  BandageIcon,
  CpuIcon,
  DatabaseIcon,
  HomeIcon,
  ListChecksIcon,
  PenToolIcon,
  PresentationIcon,
} from "lucide-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Badge } from "../ui/badge";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { useJonLabEnabled } from "../../hooks/useJonLabs";
import { countByStatus } from "../papercuts/papercuts.logic";
import { usePapercuts } from "../papercuts/usePapercuts";

export function WorkspaceSidebarTabs({ onDashboardClick }: { onDashboardClick: () => void }) {
  const navigate = useNavigate();
  const sidebarTabsEnabled = useJonLabEnabled("sidebar-tabs");
  const tokenControlEnabled = useJonLabEnabled("token-control-page");
  const designEnabled = useJonLabEnabled("design-page");
  const whiteboardEnabled = useJonLabEnabled("whiteboard-page");
  const computeEnabled = useJonLabEnabled("compute-page");
  const checksEnabled = useJonLabEnabled("checks-page");
  const telemetryEnabled = useJonLabEnabled("telemetry-page");
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { isMobile, setOpenMobile } = useSidebarMobile();

  const closeIfMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  const { environments, papercuts } = usePapercuts();
  const openPapercuts = countByStatus(papercuts).open;

  const isDashboard = pathname === "/" || pathname.startsWith("/draft/");

  const tabs = [
    {
      id: "dashboard",
      label: "Dashboard",
      icon: HomeIcon,
      active: isDashboard,
      onClick: () => {
        closeIfMobile();
        onDashboardClick();
      },
    },
    ...(telemetryEnabled
      ? [
          {
            id: "telemetry",
            label: "Telemetry & Analytics",
            icon: ActivityIcon,
            active: pathname === "/telemetry" || pathname === "/analytics",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/telemetry" });
            },
          },
        ]
      : []),
    ...(tokenControlEnabled
      ? [
          {
            id: "token-control",
            label: "Token Control",
            icon: DatabaseIcon,
            active: pathname === "/token-control",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/token-control" });
            },
          },
        ]
      : []),
    ...(computeEnabled
      ? [
          {
            id: "compute",
            label: "Compute",
            icon: CpuIcon,
            active: pathname === "/compute",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/compute" });
            },
          },
        ]
      : []),
    ...(checksEnabled
      ? [
          {
            id: "checks",
            label: "Checks",
            icon: ListChecksIcon,
            active: pathname === "/checks",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/checks" });
            },
          },
        ]
      : []),
    ...(whiteboardEnabled
      ? [
          {
            id: "whiteboard",
            label: "Whiteboard",
            icon: PresentationIcon,
            active: pathname === "/whiteboard",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/whiteboard" });
            },
          },
        ]
      : []),
    ...(designEnabled
      ? [
          {
            id: "design",
            label: "Design",
            icon: PenToolIcon,
            active: pathname === "/design",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/design" });
            },
          },
        ]
      : []),
  ] as const;
  // Papercuts stays reachable with the tabs turned off.
  const items = [
    ...(sidebarTabsEnabled ? tabs : []),
    ...(environments.length > 0
      ? [
          {
            id: "papercuts",
            label: "Papercuts",
            icon: BandageIcon,
            active: pathname === "/papercuts",
            badge: openPapercuts,
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/papercuts" });
            },
          },
        ]
      : []),
  ];
  if (items.length === 0) return null;

  return (
    // Off fine pointers the header's icon buttons reach 8px below the row; start clear of them.
    <div className="mt-1.5 border-b border-sidebar-border/70 pb-2 not-pointer-fine:mt-2">
      <SidebarMenu>
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <SidebarMenuItem key={item.id}>
              <SidebarMenuButton isActive={item.active} onClick={item.onClick}>
                <Icon className="size-4 shrink-0" />
                <span className="truncate">{item.label}</span>
                {"badge" in item && item.badge > 0 ? (
                  <Badge className="ml-auto" variant="secondary" aria-label={`${item.badge} open`}>
                    {item.badge}
                  </Badge>
                ) : null}
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </div>
  );
}
