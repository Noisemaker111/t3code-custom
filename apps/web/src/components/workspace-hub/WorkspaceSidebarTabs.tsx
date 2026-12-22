import {
  ActivityIcon,
  BrainCircuitIcon,
  CpuIcon,
  DatabaseIcon,
  HomeIcon,
  PenToolIcon,
} from "lucide-react";
import { useEffect } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { useJonLabEnabled } from "../../hooks/useJonLabs";
import { prefetchHubBootstrap } from "./hubApi";

export function WorkspaceSidebarTabs({ onDashboardClick }: { onDashboardClick: () => void }) {
  const navigate = useNavigate();
  const sidebarTabsEnabled = useJonLabEnabled("sidebar-tabs");
  const ettinEnabled = useJonLabEnabled("ettin-page");
  const tokenControlEnabled = useJonLabEnabled("token-control-page");
  const designEnabled = useJonLabEnabled("design-page");
  const computeEnabled = useJonLabEnabled("compute-page");
  const telemetryEnabled = useJonLabEnabled("telemetry-page");
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { isMobile, setOpenMobile } = useSidebarMobile();

  useEffect(() => {
    if (sidebarTabsEnabled) void prefetchHubBootstrap();
  }, [sidebarTabsEnabled]);

  const closeIfMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  if (!sidebarTabsEnabled) return null;

  const isDashboard = pathname === "/" || pathname.startsWith("/draft/");

  const items = [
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
    ...(ettinEnabled
      ? [
          {
            id: "ettin",
            label: "Ettin",
            icon: BrainCircuitIcon,
            active: pathname === "/ettin",
            onClick: () => {
              closeIfMobile();
              void navigate({ to: "/ettin" });
            },
          },
        ]
      : []),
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

  return (
    // Off fine pointers the header's icon buttons reach 8px below the row; start clear of them.
    <div className="mt-1.5 border-b border-sidebar-border/70 pb-2 not-pointer-fine:mt-2">
      <SidebarMenu className="gap-0.5">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <SidebarMenuItem key={item.id}>
              <SidebarMenuButton
                isActive={item.active}
                onClick={item.onClick}
                className="h-8 gap-2.5 rounded-lg px-2.5 text-[13px] font-medium"
              >
                <Icon className="size-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </div>
  );
}
