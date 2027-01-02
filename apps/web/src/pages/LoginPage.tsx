import { queryKeys } from "@/lib/query-keys";
import { authApi } from "@/features/auth";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import { Spinner, Wordmark } from "../components/ui";

import { safeNextPath, useBootstrap } from "../lib/auth";
import { clearPendingHandoff } from "@/features/chat/handoff";

export const LoginPage = () => {
  const [passcode, setPasscode] = useState("");
  const [searchParams] = useSearchParams();
  const nextPath = safeNextPath(searchParams.get("next"));
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const authConfig = useQuery({
    queryKey: queryKeys.authConfig,
    queryFn: authApi.authConfig,
    retry: 1,
    staleTime: 60_000,
  });
  const bootstrap = useBootstrap(
    Boolean(authConfig.data && authConfig.data.has_session_cookie !== false),
  );

  const passcodeLogin = useMutation({
    mutationFn: () => authApi.login(passcode),
    onSuccess: async () => {
      clearPendingHandoff();
      queryClient.clear();
      try {
        await queryClient.fetchQuery({
          queryKey: queryKeys.bootstrap,
          queryFn: () => authApi.bootstrap(),
        });
      } catch {
        // Proceed where AppLayout handles bootstrap state.
      }
      navigate(nextPath, { replace: true });
    },
  });

  if (bootstrap.data) {
    return <Navigate to={nextPath} replace />;
  }

  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <Wordmark name="拾光" />

        {authConfig.isPending && (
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

        {authConfig.data && (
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
