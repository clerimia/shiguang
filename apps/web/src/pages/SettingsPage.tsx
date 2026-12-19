import { useShortcut } from "@ui-sdk/react/shortcuts";
import { ChevronLeft, ChevronRight, Cpu, User, Plug, SlidersHorizontal } from "lucide-react";
import { useEffect } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { useSelfBootstrap } from "@/lib/auth";
import {
  defaultHomeRoute,
  resolveSettingsSection,
  useCare,
  visibleSettingsSections,
  type SettingsSection,
} from "@/lib/care";
import { useShellActions } from "@/lib/shell-actions";
import { cn } from "@/lib/utils";
import { AccountSettings } from "./settings/AccountSettings";
import { ModelSettings } from "./settings/ModelSettings";
import { ConnectorSettings } from "./settings/ConnectorSettings";
import { GeneralSettings } from "./settings/GeneralSettings";
import { Card, Status } from "./settings/SettingsUi";

const groups = {
  account: { label: "账号与安全", icon: User },
  model: { label: "模型与用量", icon: Cpu },
  connectors: { label: "连接器", icon: Plug },
  general: { label: "通用", icon: SlidersHorizontal },
};

const readFromState = (state: unknown): string | null => {
  if (!state || typeof state !== "object" || !("from" in state)) return null;
  const from = (state as { from?: unknown }).from;
  return typeof from === "string" && from.startsWith("/") && !from.startsWith("/settings")
    ? from
    : null;
};

export function SettingsPage() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const desktop = Boolean(useShellActions()?.isDesktop);
  const { data } = useSelfBootstrap();
  const { careMember, setCareMember, viewMemberId } = useCare();
  const raw = params.get("section");
  const resolved = data ? resolveSettingsSection(raw, data.me) : null;
  const section = resolved === "briefing" ? null : (resolved ?? (desktop ? "account" : null));

  useEffect(() => {
    if (!data || raw === resolved || resolved === "briefing") return;
    setParams(resolved ? { section: resolved } : {}, {
      replace: true,
      state: { ...location.state, anchor: resolved ? raw : null },
    });
  }, [data, raw, resolved, setParams, location.state]);

  const anchor = location.state?.anchor;
  useEffect(() => {
    if (!anchor || (anchor === "household" && data?.me.role !== "admin")) return;
    const focus = () => {
      const target = document.getElementById(anchor);
      if (!target) return false;
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "nearest" });
      return true;
    };
    if (focus()) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [anchor, section, data?.me.role]);

  function goBack() {
    if (!desktop && section) {
      if (location.state?.fromList) navigate(-1);
      else setParams({}, { replace: true, state: { from: readFromState(location.state) } });
      return;
    }
    navigate(readFromState(location.state) ?? defaultHomeRoute(data?.me, desktop), {
      replace: true,
    });
  }
  useShortcut("Escape", goBack, {
    when: () => !document.querySelector('[role="dialog"],[role="alertdialog"]'),
    description: "返回",
  });
  if (!data) return null;
  if (resolved === "briefing") return <Navigate to="/briefing" replace />;
  const allowed = visibleSettingsSections(data.me);
  function open(next: SettingsSection) {
    setParams(
      { section: next },
      { replace: desktop, state: { from: readFromState(location.state), fromList: !desktop } },
    );
  }
  const panel = (
    <div key={viewMemberId} className="space-y-5 pb-10">
      {section === "account" && <AccountSettings bootstrap={data} />}
      {section === "model" && <ModelSettings />}
      {section === "connectors" && <ConnectorSettings />}
      {section === "general" && <GeneralSettings me={data.me} />}
    </div>
  );

  return (
    <div
      className={cn(
        "settings-page mx-auto flex h-full min-h-0 w-full flex-col",
        desktop ? "@container/settings max-w-[920px] px-6" : "single-col px-3 sm:px-4",
      )}
    >
      <header
        className={cn(
          "flex min-h-14 shrink-0 items-center gap-3",
          desktop ? "mb-4" : "mb-3 justify-between",
        )}
      >
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={goBack}
          className="size-9 bg-white shadow-soft"
        >
          <ChevronLeft />
        </Button>
        <h1 className="truncate text-[17px] font-medium text-heading">
          {desktop || !section ? "设置" : groups[section].label}
        </h1>
        {desktop && careMember ? (
          <Button variant="ghost" className="ml-auto max-w-1/2" onClick={() => setCareMember(null)}>
            <Status tone="care">{careMember.display_name}</Status>返回我的
          </Button>
        ) : (
          <span className="size-9" aria-hidden />
        )}
      </header>
      {!desktop && careMember && (
        <Button
          variant="ghost"
          className="mb-3 max-w-full self-end"
          onClick={() => setCareMember(null)}
        >
          <Status tone="care">{careMember.display_name}</Status>返回我的
        </Button>
      )}
      {desktop && section ? (
        <Tabs<SettingsSection>
          orientation="vertical"
          value={section}
          onValueChange={(next) => {
            if (next) open(next);
          }}
          className="min-h-0 flex-1 flex-row gap-6"
        >
          <aside className="w-[200px] shrink-0 overflow-y-auto">
            <TabsList variant="sidebar" aria-label="设置分组">
              {allowed.map((key) => {
                const { icon: Icon, label } = groups[key];
                return (
                  <TabsTrigger variant="sidebar" key={key} value={key}>
                    <Icon />
                    {label}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </aside>
          <TabsContent
            key={section}
            value={section}
            className="no-scrollbar min-w-0 overflow-y-auto"
          >
            {panel}
          </TabsContent>
        </Tabs>
      ) : (
        <div key={section} className="no-scrollbar -mx-2 min-h-0 flex-1 overflow-y-auto px-2">
          {section ? (
            panel
          ) : (
            <Card>
              {allowed.map((key) => {
                const { icon: Icon, label } = groups[key];
                return (
                  <Button
                    variant="ghost"
                    className="h-auto w-full justify-start gap-3 rounded-none px-4 py-3.5 text-[14px] font-normal text-heading"
                    key={key}
                    onClick={() => open(key)}
                  >
                    <Icon />
                    {label}
                    <ChevronRight className="ml-auto text-muted-foreground" />
                  </Button>
                );
              })}
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
