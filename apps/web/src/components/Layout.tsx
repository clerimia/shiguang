import type { Bootstrap } from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import { BookOpen, CalendarDays, MessageCircle, PanelRightClose, Sun } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { Link, Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import { setCareDeniedHandler, setCareMemberId } from "../lib/api";
import { authErrorStatus, useSelfBootstrap } from "../lib/auth";
import { CareContext, defaultHomeRoute, useCare, type CareContextValue } from "../lib/care";
import { clearPendingHandoff } from "../lib/handoff";
import { RealtimeProvider } from "../lib/realtime";
import { DESKTOP_MEDIA_QUERY, ShellActionsContext, type ShellActions } from "../lib/shell-actions";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Resizable, ResizableHandle, ResizablePanel } from "@/components/ui/resizable";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChatPane } from "../pages/ChatPage";
import { CorridorPage } from "../pages/CorridorPage";
import { CompanionDialog } from "./CompanionDialog";
import { useToast } from "./toast";
import { LogoMark, Spinner } from "./ui";

type PanelTabKey = "briefing" | "corridor" | "memories";

interface NavItem {
  key: "chat" | PanelTabKey;
  href: string;
  label: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  match: (path: string) => boolean;
}

const PANEL_TABS: Array<NavItem & { key: PanelTabKey }> = [
  {
    key: "briefing",
    href: "/briefing",
    label: "简报",
    icon: CalendarDays,
    match: (path) => path.startsWith("/briefing"),
  },
  {
    key: "corridor",
    href: "/corridor",
    label: "回廊",
    icon: Sun,
    match: (path) => path === "/" || path.startsWith("/corridor"),
  },
  {
    key: "memories",
    href: "/memories",
    label: "记忆",
    icon: BookOpen,
    match: (path) => path.startsWith("/memories"),
  },
];

const MOBILE_NAV: NavItem[] = [
  {
    key: "chat",
    href: "/chat",
    label: "聊天",
    icon: MessageCircle,
    match: (path) => path === "/chat",
  },
  ...PANEL_TABS,
];

const useIsDesktop = (): boolean => {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches : true,
  );

  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return desktop;
};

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
  const { isCareView } = useCare();
  const isDesktop = useIsDesktop();
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);

  const fontScale = bootstrap.me.font_scale;
  useEffect(() => {
    document.documentElement.dataset.fontScale = fontScale;
    return () => {
      delete document.documentElement.dataset.fontScale;
    };
  }, [fontScale]);

  const isChatRoute = location.pathname === "/chat";
  const isSettingsRoute = location.pathname.startsWith("/settings");

  const activePanelTab =
    isDesktop && isChatRoute
      ? "corridor"
      : (PANEL_TABS.find((item) => item.match(location.pathname))?.key ?? "");
  const activeMobileNav =
    MOBILE_NAV.find((item) => item.match(location.pathname)) ?? MOBILE_NAV[0]!;

  const shellActions = useMemo<ShellActions>(
    () => ({
      openSettings: () => {
        setPanelCollapsed(false);
        const existingFrom =
          location.state && typeof location.state === "object" && "from" in location.state
            ? (location.state as { from?: unknown }).from
            : undefined;
        const fallbackFrom = defaultHomeRoute(bootstrap.me, isDesktop);
        const from = isSettingsRoute
          ? typeof existingFrom === "string" &&
            existingFrom.startsWith("/") &&
            !existingFrom.startsWith("/settings")
            ? existingFrom
            : fallbackFrom
          : isDesktop && isChatRoute
            ? "/corridor"
            : `${location.pathname}${location.search}`;
        navigate("/settings", { state: { from } });
      },
      openProfile: () => {
        setPanelCollapsed(false);
        navigate("/tasks");
      },
      openRightPanel: () => setPanelCollapsed(false),
      panelCollapsed,
      setPanelCollapsed,
      isDesktop,
    }),
    [
      navigate,
      panelCollapsed,
      isDesktop,
      isSettingsRoute,
      isChatRoute,
      location.pathname,
      location.search,
      location.state,
      bootstrap.me,
    ],
  );

  const rightContent = (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center py-24">
          <Spinner className="text-muted-foreground/50" />
        </div>
      }
    >
      {isDesktop && isChatRoute ? <CorridorPage /> : <Outlet />}
    </Suspense>
  );

  return (
    <ShellActionsContext.Provider value={shellActions}>
      <div data-font-scale={fontScale} className="h-dvh overflow-hidden">
        {isDesktop ? (
          <div className="h-full p-3">
            {panelCollapsed ? (
              <div className="h-full min-h-0">
                <ChatPane />
              </div>
            ) : (
              <Resizable
                autoSaveId="shiguang-desktop-shell"
                orientation="horizontal"
                className="h-full"
              >
                <ResizablePanel id="chat-pane" defaultSize={46} minSize="380px" maxSize="65%">
                  <div className="h-full min-h-0">
                    <ChatPane />
                  </div>
                </ResizablePanel>

                <ResizableHandle />

                <ResizablePanel id="context-pane" defaultSize={54} minSize="360px">
                  <section
                    aria-label="上下文面板"
                    className={cn(
                      "relative flex h-full min-h-0 flex-col overflow-hidden rounded-[20px] border border-glass-border shadow-glass",
                      isSettingsRoute ? "bg-modal-surface" : "today-panel",
                    )}
                  >
                    {!isSettingsRoute && (
                      <header className="relative z-20 flex shrink-0 items-center justify-center px-4 pt-3 pb-2">
                        <Tabs
                          value={activePanelTab}
                          onValueChange={(next) => {
                            const target = PANEL_TABS.find((item) => item.key === next);
                            if (target) navigate(target.href);
                          }}
                        >
                          <TabsList aria-label="面板切换">
                            {PANEL_TABS.map((item) => (
                              <TabsTrigger key={item.key} value={item.key}>
                                {item.label}
                              </TabsTrigger>
                            ))}
                          </TabsList>
                        </Tabs>
                        <button
                          type="button"
                          aria-label="收起右侧面板"
                          onClick={() => setPanelCollapsed(true)}
                          className="absolute right-4 flex size-8 items-center justify-center rounded-full border border-glass-border bg-white/75 text-foreground/75 shadow-soft backdrop-blur-md transition-colors hover:bg-white hover:text-heading"
                        >
                          <PanelRightClose size={15} />
                        </button>
                      </header>
                    )}
                    <main className="min-h-0 min-w-0 flex-1 overflow-hidden">
                      <div className="sr-only" aria-live="polite">
                        {PANEL_TABS.find((t) => t.key === activePanelTab)?.label ?? "详情"}
                      </div>
                      {rightContent}
                    </main>
                  </section>
                </ResizablePanel>
              </Resizable>
            )}
          </div>
        ) : (
          <div className="relative flex h-full flex-col overflow-hidden">
            <main
              className={cn(
                "min-h-0 min-w-0 flex-1 overflow-hidden",
                isSettingsRoute ? "bg-modal-surface" : !isChatRoute && "today-panel rounded-none",
              )}
            >
              <div className="sr-only" aria-live="polite">
                {activeMobileNav.label}
              </div>
              {rightContent}
            </main>

            {!isSettingsRoute && (
              <nav
                className="safe-bottom pointer-events-none absolute inset-x-0 bottom-0 z-30 px-3 sm:px-4"
                aria-label="移动端导航"
              >
                <div className="floating-island single-col pointer-events-auto flex items-center justify-around rounded-full p-1">
                  {MOBILE_NAV.map((item) => {
                    const active = item.match(location.pathname);
                    const Icon = item.icon;
                    return (
                      <Link
                        key={item.href}
                        to={item.href}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1.5 text-[11px] font-medium transition-colors",
                          active ? "bg-secondary/90 text-heading" : "text-muted-foreground",
                        )}
                      >
                        <Icon size={18} />
                        <span className="max-w-full truncate">{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              </nav>
            )}
          </div>
        )}

        <CompanionDialog
          open={!isCareView && !onboardingDismissed && bootstrap.needs_onboarding}
          mode="onboarding"
          companion={bootstrap.companion}
          onClose={() => {
            setOnboardingDismissed(true);
            void queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] });
          }}
        />
      </div>
    </ShellActionsContext.Provider>
  );
};

export const AppLayout = () => {
  const bootstrap = useSelfBootstrap();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [careMemberId, setCareMemberIdState] = useState<string | null>(null);
  const careMemberIdRef = useRef<string | null>(null);

  const setCareMember = useCallback((nextId: string | null) => {
    careMemberIdRef.current = nextId;
    setCareMemberId(nextId);
    clearPendingHandoff();
    setCareMemberIdState(nextId);
  }, []);

  const handleCareDenied = useCallback(
    (deniedId: string) => {
      if (careMemberIdRef.current !== deniedId) return;
      setCareMember(null);
      void queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] });
      toast("已返回我的视角");
    },
    [queryClient, setCareMember, toast],
  );

  useEffect(() => {
    setCareDeniedHandler(handleCareDenied);
    return () => setCareDeniedHandler(null);
  }, [handleCareDenied]);

  useEffect(() => {
    if (bootstrap.isError) {
      careMemberIdRef.current = null;
      setCareMemberId(null);
      setCareMemberIdState(null);
    }
  }, [bootstrap.isError]);

  const careMember = useMemo(() => {
    if (!careMemberId || !bootstrap.data || bootstrap.data.me.role !== "admin") return null;
    const found = bootstrap.data.members?.find((item) => item.id === careMemberId) ?? null;
    if (!found || found.status !== "active" || !found.care_visible) return null;
    return found;
  }, [bootstrap.data, careMemberId]);

  useEffect(() => {
    if (!bootstrap.data || !careMemberId) return;
    if (bootstrap.data.me.role !== "admin" || !careMember) {
      setCareMember(null);
      toast("已返回我的视角");
    }
  }, [bootstrap.data, careMember, careMemberId, setCareMember, toast]);

  const selfId = bootstrap.data?.me.id ?? "self";
  const effectiveCareId = careMember ? careMember.id : null;
  const viewMemberId = effectiveCareId ?? selfId;

  const careValue = useMemo<CareContextValue>(
    () => ({
      careMemberId: effectiveCareId,
      viewMemberId,
      viewScope: effectiveCareId ?? "self",
      isCareView: Boolean(effectiveCareId),
      careMember,
      setCareMember,
    }),
    [effectiveCareId, viewMemberId, careMember, setCareMember],
  );

  if (bootstrap.isPending) return <Splash />;
  if (bootstrap.isError) {
    if (authErrorStatus(bootstrap.error) === 401) return <Navigate to="/login" replace />;
    return <BootError onRetry={() => void bootstrap.refetch()} />;
  }

  return (
    <CareContext.Provider value={careValue}>
      <RealtimeProvider
        careMemberId={effectiveCareId}
        viewMemberId={viewMemberId}
        onCareDenied={handleCareDenied}
      >
        <Shell bootstrap={bootstrap.data} />
      </RealtimeProvider>
    </CareContext.Provider>
  );
};
