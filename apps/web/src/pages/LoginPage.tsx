import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import { Spinner, Wordmark } from "../components/ui";
import { api } from "../lib/api";
import { authErrorStatus, useBootstrap } from "../lib/auth";
import { clearPendingHandoff } from "../lib/handoff";

export const LoginPage = () => {
  const [passcode, setPasscode] = useState("");
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const authConfig = useQuery({
    queryKey: ["auth-config"],
    queryFn: api.authConfig,
    retry: 1,
    staleTime: 60_000,
  });
  const hasSessionCookie = Boolean(authConfig.data && authConfig.data.has_session_cookie !== false);
  const bootstrap = useBootstrap(hasSessionCookie);

  const passcodeLogin = useMutation({
    mutationFn: () => api.login(passcode),
    onSuccess: async (res) => {
      clearPendingHandoff();
      queryClient.clear();
      try {
        const boot = await queryClient.fetchQuery({
          queryKey: ["bootstrap"],
          queryFn: () => api.bootstrap(),
        });
        const pending = boot.needs_onboarding || boot.onboarding_status === "pending";
        navigate(pending ? "/welcome" : "/chat", { replace: true });
        return;
      } catch {
        navigate(res.needs_onboarding ? "/welcome" : "/chat", { replace: true });
      }
    },
  });

  if (bootstrap.data) {
    const pending =
      bootstrap.data.needs_onboarding || bootstrap.data.onboarding_status === "pending";
    return <Navigate to={pending ? "/welcome" : "/chat"} replace />;
  }

  const bootstrapFailed =
    hasSessionCookie && bootstrap.isError && authErrorStatus(bootstrap.error) !== 401;

  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <Wordmark name="拾光" />

        {(authConfig.isPending || (hasSessionCookie && bootstrap.isLoading)) && (
          <div className="mt-8 flex justify-center py-8">
            <Spinner className="text-muted-foreground/60" />
          </div>
        )}

        {authConfig.isError && (
          <div className="mt-8 space-y-4">
            <p role="alert" className="text-xs text-destructive">
              {authConfig.error instanceof Error ? authConfig.error.message : "加载登录配置失败"}
            </p>
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => void authConfig.refetch()}
            >
              重试
            </Button>
          </div>
        )}

        {!authConfig.isPending && !authConfig.isError && bootstrapFailed && (
          <div className="mt-8 space-y-4">
            <p role="alert" className="text-xs text-destructive">
              无法连接服务
            </p>
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => void bootstrap.refetch()}
            >
              重试
            </Button>
          </div>
        )}

        {authConfig.data && !bootstrap.isLoading && !bootstrapFailed && (
          <form
            className="mt-8"
            onSubmit={(event) => {
              event.preventDefault();
              if (passcode.trim() && !passcodeLogin.isPending) passcodeLogin.mutate();
            }}
          >
            <Label htmlFor="passcode" className="mb-2">
              登录口令
            </Label>
            <PasswordInput
              value={passcode}
              autoComplete="current-password"
              className="h-11 bg-white/80 text-base"
              onValueChange={setPasscode}
            >
              <PasswordInputControl
                id="passcode"
                autoFocus
                placeholder="••••••••"
                className="tracking-[0.2em]"
              />
              <PasswordInputToggle />
            </PasswordInput>
            {passcodeLogin.isError && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {passcodeLogin.error instanceof Error ? passcodeLogin.error.message : "登录失败"}
              </p>
            )}
            <Button
              type="submit"
              variant="brand"
              size="lg"
              className="mt-4 w-full"
              disabled={!passcode.trim() || passcodeLogin.isPending}
            >
              {passcodeLogin.isPending ? <Spinner /> : "进入"}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
};
