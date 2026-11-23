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
import { CompanionDialog } from "./CompanionDialog";
import { useToast } from "./toast";
import { LogoMark, Spinner, StatusDot, Wordmark } from "./ui";

interface NavItem {
  href: string;
  label: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  match: (path: string) => boolean;
}

const NAV: NavItem[] = [
  {
    href: "/",
    label: "时光回廊",
    icon: Sun,
    match: (path) => path === "/" || path.startsWith("/corridor"),
  },
  { href: "/chat", label: "主对话", icon: MessageCircle, match: (path) => path === "/chat" },
  { href: "/tasks", label: "任务", icon: ListChecks, match: (path) => path.startsWith("/tasks") },
  {
    href: "/memories",
    label: "活记忆",
    icon: BookOpen,
    match: (path) => path.startsWith("/memories"),
  },
  {
    href: "/inspector",
    label: "透明视界",
    icon: Telescope,
    match: (path) => path.startsWith("/inspector"),
  },
];

const Splash = () => (
  <div className="flex min-h-dvh flex-col items-center justify-center gap-5">
    <LogoMark size={54} />
    <div className="font-display text-2xl tracking-[0.2em] text-ink">拾光</div>
    <div className="h-px w-24 animate-pulse bg-gradient-to-r from-transparent via-amber/60 to-transparent" />
  </div>
);

const BootError = ({ onRetry }: { onRetry: () => void }) => (
  <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
    <LogoMark size={44} />
    <h1 className="font-display text-xl text-ink">没能连接到时光服务</h1>
    <p className="max-w-md text-sm text-ink-mute">
      请确认 Cloudflare Worker 已在本地启动（默认 8787 端口），然后重试。
    </p>
    <button type="button" className="btn-primary" onClick={onRetry}>
      重新连接
    </button>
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

  return (
    <div className="min-h-dvh">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line/70 bg-paper/65 px-4 py-6 backdrop-blur-md md:flex">
        <Link to="/" className="mb-9 px-2">
          <Wordmark />
        </Link>
        <nav className="flex flex-col gap-1">
          {NAV.map((item) => {
            const active = item.match(location.pathname);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                to={item.href}
                className={cn("rail-link", active && "rail-link-active")}
              >
                <Icon size={17} strokeWidth={active ? 2.1 : 1.8} />
                <span>{item.label}</span>
                {item.href === "/chat" && active && (
                  <span className="ml-auto size-1.5 rounded-full bg-amber" />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="mt-auto space-y-3">
          <div className="rounded-2xl border border-line/80 bg-paper-card/60 px-3.5 py-3">
            <div className="flex items-center gap-2">
              <StatusDot online={realtime.status === "online"} />
              <span className="text-sm font-medium text-ink">{companionName}</span>
            </div>
            <p className="mt-1.5 text-[11px] leading-5 text-ink-mute">
              {bootstrap.companion.quiet_mode ? "安静模式 · 默认不打扰" : "主动模式"}
            </p>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="mt-2 inline-flex items-center gap-1 text-[11px] text-amber hover:underline"
            >
              <Settings size={12} /> 设置
            </button>
          </div>
          <button
            type="button"
            onClick={() => logout.mutate()}
            className="rail-link w-full text-ink-mute"
          >
            <LogOut size={16} />
            <span>退出登录</span>
            {logout.isPending && <Spinner className="ml-auto" />}
          </button>
        </div>
      </aside>

      <div className="md:pl-60">
        <header className="sticky top-0 z-20 flex items-center justify-between border-b border-line/60 bg-paper/80 px-4 py-3 backdrop-blur-md md:hidden">
          <Link to="/">
            <Wordmark compact />
          </Link>
          <div className="flex items-center gap-3">
            <StatusDot online={realtime.status === "online"} />
            <button
              type="button"
              aria-label="设置"
              className="rounded-full p-2 text-ink-mute hover:bg-paper-deep"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings size={17} />
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-5xl px-4 pt-6 pb-28 sm:px-6 md:pt-10 md:pb-14">
          <Suspense
            fallback={
              <div className="flex justify-center py-24">
                <Spinner className="text-ink-faint" />
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </main>
      </div>

      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-line/70 bg-paper/90 px-2 pt-1.5 backdrop-blur-md md:hidden">
        <div className="flex items-center justify-around">
          {NAV.map((item) => {
            const active = item.match(location.pathname);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                to={item.href}
                className={cn(
                  "flex min-w-14 flex-col items-center gap-1 rounded-xl px-2 py-1.5 text-[10px]",
                  active ? "text-ink" : "text-ink-mute",
                )}
              >
                <Icon size={19} strokeWidth={active ? 2.2 : 1.8} />
                <span>{item.label === "透明视界" ? "视界" : item.label}</span>
                <span
                  className={cn(
                    "h-1 w-1 rounded-full transition-colors",
                    active ? "bg-amber" : "bg-transparent",
                  )}
                />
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
