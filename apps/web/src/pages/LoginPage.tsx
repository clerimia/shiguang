import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import { Spinner, Wordmark } from "../components/ui";

export const LoginPage = () => {
  const [passcode, setPasscode] = useState("");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const bootstrap = useBootstrap();

  const login = useMutation({
    mutationFn: () => api.login(passcode),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      navigate("/", { replace: true });
    },
  });

  if (bootstrap.data) return <Navigate to="/" replace />;

  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <Wordmark />
        <form
          className="mt-8"
          onSubmit={(event) => {
            event.preventDefault();
            if (passcode.trim()) login.mutate();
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
          {login.isError && (
            <p className="mt-2 text-xs text-destructive">
              {login.error instanceof Error ? login.error.message : "登录失败"}
            </p>
          )}
          <Button
            type="submit"
            variant="brand"
            size="lg"
            className="mt-4 w-full"
            disabled={!passcode.trim() || login.isPending}
          >
            {login.isPending ? <Spinner /> : "进入"}
          </Button>
        </form>
      </div>
    </div>
  );
};
