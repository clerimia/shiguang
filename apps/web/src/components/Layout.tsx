import type { Bootstrap } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  ListChecks,
  LogOut,
  MessageCircle,
  Settings,
  Sun,
  Telescope,
} from "lucide-react";
import { Suspense, useState, type ComponentType } from "react";
import { Link, Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { authErrorStatus, useBootstrap } from "../lib/auth";
import { RealtimeProvider, useRealtime } from "../lib/realtime";
import { cn } from "../lib/utils";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CompanionDialog } from "./CompanionDialog";
import { ContextPanel } from "./ContextPanel";
import { useToast } from "./toast";
import { LogoMark, Spinner, StatusDot, Wordmark } from "./ui";

interface NavItem {
  href: string;
  label: string;
  shortLabel: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  match: (path: string) => boolean;
}

const NAV: NavItem[] = [
  {
    href: "/",
    label: "时光回廊",
    shortLabel: "回廊",
    icon: Sun,
    match: (path) => path === "/" || path.startsWith("/corridor"),
  },
  {
    href: "/chat",
    label: "主对话",
    shortLabel: "对话",
    icon: MessageCircle,
    match: (path) => path === "/chat",
  },
  {
    href: "/tasks",
    label: "任务",
    shortLabel: "任务",
    icon: ListChecks,
    match: (path) => path.startsWith("/tasks"),
  },
  {
    href: "/memories",
    label: "活记忆",
    shortLabel: "记忆",
    icon: BookOpen,
    match: (path) => path.startsWith("/memories"),
  },
  {
    href: "/inspector",
    label: "透明视界",
    shortLabel: "视界",
    icon: Telescope,
    match: (path) => path.startsWith("/inspector"),
  },
];

const Splash = () => (
  <div className="flex min-h-dvh items-center justify-center">
    <LogoMark size={36} />
  </div>
);

const BootError = ({ onRetry }: { onRetry: () => void }) => (
  <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
    <LogoMark size={36} />
    <h1 className="text-base font-medium text-heading">没能连接到时光服务</h1>
    <Button variant="secondary" onClick={onRetry}>
      重试
    </Button>
  </div>
);

const Shell = ({ bootstrap }: { bootstrap: Bootstrap }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const realtime = useRealtime();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(bootstrap.needs_onboarding);

  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      queryClient.clear();
      navigate("/login", { replace: true });
    },
    onError: () => toast("退出失败，请重试", "error"),
  });

  const companionName = bootstrap.companion.name.trim() || "未命名助手";
  const online = realtime.status === "online";
  const activeItem = NAV.find((item) => item.match(location.pathname)) ?? NAV[0]!;
  const isFeed = location.pathname === "/" || location.pathname === "/chat";

  return (
    <div className="min-h-dvh lg:p-3">
      <div className="lg:grid lg:min-h-[calc(100dvh-24px)] lg:grid-cols-[minmax(0,1fr)_minmax(360px,34vw)] lg:gap-3">
        <main
          className={cn(
            "min-w-0 px-4 sm:px-6 lg:px-0",
            isFeed ? "pb-48 md:pb-36" : "pb-16 md:pb-20",
          )}
        >
          <div className="mx-auto w-full max-w-[640px]">
            <div className="flex items-center gap-2 pt-4 lg:pt-1">
              <Link to="/" className="shrink-0" aria-label="回到首页">
                <Wordmark compact />
              </Link>

              <nav
                className="ml-2 hidden items-center rounded-full border border-white/45 bg-white/38 p-1 shadow-soft backdrop-blur-xl md:flex"
                aria-label="主导航"
              >
                {NAV.map((item) => {
                  const active = item.match(location.pathname);
                  return (
                    <Link
                      key={item.href}
                      to={item.href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "rounded-full px-3 py-1.5 text-[12px] transition-colors",
                        active
                          ? "bg-white text-heading shadow-soft"
                          : "text-muted-foreground hover:bg-white/60 hover:text-foreground",
                      )}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>

              <div className="ml-auto flex items-center gap-2">
                <span className="inline-flex" title={online ? "实时连接正常" : "实时连接断开"}>
                  <StatusDot online={online} />
                </span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="账户与设置"
                      className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    >
                      <Avatar className="size-8 ring-2 ring-white/70">
                        <AvatarFallback className="text-[11px]">
                          {companionName.slice(0, 1)}
                        </AvatarFallback>
                      </Avatar>
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-44">
                    <DropdownMenuLabel>{companionName}</DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                      <Settings /> 助手设置
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={logout.isPending}
                      onSelect={() => logout.mutate()}
                    >
                      <LogOut /> 退出登录
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div className="sr-only" aria-live="polite">
              {activeItem.label}
            </div>
            <Suspense
              fallback={
                <div className="flex justify-center py-24">
                  <Spinner className="text-muted-foreground/50" />
                </div>
              }
            >
              <Outlet />
            </Suspense>
          </div>
        </main>
        <ContextPanel bootstrap={bootstrap} online={online} />
      </div>

      <nav className="safe-bottom fixed inset-x-3 bottom-3 z-30 md:hidden" aria-label="移动端导航">
        <div className="glass-panel-strong flex items-center justify-around rounded-full px-1.5 py-1.5">
          {NAV.map((item) => {
            const active = item.match(location.pathname);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                to={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-w-14 flex-col items-center gap-1 rounded-full px-2 py-1.5 text-[11px] transition-colors",
                  active ? "bg-white text-heading shadow-soft" : "text-muted-foreground",
                )}
              >
                <Icon size={18} />
                <span>{item.shortLabel}</span>
              </Link>
            );
          })}
        </div>
      </nav>

      <CompanionDialog
        open={settingsOpen}
        mode="settings"
        companion={bootstrap.companion}
        onClose={() => setSettingsOpen(false)}
      />
      <CompanionDialog
        open={onboardingOpen && bootstrap.needs_onboarding}
        mode="onboarding"
        companion={bootstrap.companion}
        onClose={() => {
          setOnboardingOpen(false);
          void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
        }}
      />
    </div>
  );
};

export const AppLayout = () => {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <Splash />;
  if (bootstrap.isError) {
    if (authErrorStatus(bootstrap.error) === 401) return <Navigate to="/login" replace />;
    return <BootError onRetry={() => void bootstrap.refetch()} />;
  }
  return (
    <RealtimeProvider>
      <Shell bootstrap={bootstrap.data} />
    </RealtimeProvider>
  );
};
