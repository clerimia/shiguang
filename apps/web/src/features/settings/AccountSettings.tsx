import { settingsApi } from "@/features/settings/api";
import { authApi } from "@/features/auth";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Status } from "@/components/ui/status";

import { clearPendingHandoff } from "@/features/chat/handoff";
import { settingsKeys } from "./sections";
import { Card, SectionTitle } from "./SettingsUi";

export function AccountSettings() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const overview = useQuery({
    queryKey: settingsKeys.overview,
    queryFn: settingsApi.settingsOverview,
    retry: false,
  });

  const logout = useMutation({
    mutationFn: authApi.logout,
    onSuccess: () => {
      clearPendingHandoff();
      queryClient.clear();
      navigate("/login", { replace: true });
    },
    onError: () => toast("退出失败，请重试", "error"),
  });

  const sessionVersion = overview.data?.account.session_version;

  return (
    <>
      <div>
        <SectionTitle title="会话" />
        <Card>
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-[14px] text-heading">登录方式</span>
            <Status tone="success">口令登录</Status>
          </div>
          {sessionVersion !== undefined && (
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <span className="text-[14px] text-heading">会话版本</span>
              <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                v{sessionVersion}
              </span>
            </div>
          )}
        </Card>
      </div>

      <Button
        variant="ghost"
        type="button"
        disabled={logout.isPending}
        onClick={() => logout.mutate()}
        className="flex h-auto w-full items-center justify-center gap-2 rounded-[20px] bg-white py-3.5 text-[14px] font-medium text-destructive shadow-soft transition-colors hover:bg-white/80 disabled:opacity-45"
      >
        <LogOut size={15} />
        <span>{logout.isPending ? "正在退出…" : "退出登录"}</span>
      </Button>
    </>
  );
}
