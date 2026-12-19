import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OTPInput, OTPInputGroup, OTPInputSlot } from "@/components/ui/otp-input";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import { Spinner, Wordmark } from "../components/ui";
import { api, setCareMemberId } from "../lib/api";
import { useSelfBootstrap } from "../lib/auth";
import { defaultHomeRoute } from "../lib/care";
import { clearPendingHandoff } from "../lib/handoff";
import { DESKTOP_MEDIA_QUERY } from "../lib/shell-actions";

const OTP_SLOTS = [0, 1, 2, 3, 4, 5] as const;

const isDesktopViewport = (): boolean =>
  typeof window !== "undefined" ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches : true;

export const LoginPage = () => {
  const [params] = useSearchParams();
  const urlEmail = params.get("email")?.trim() ?? "";
  const prevUrlEmailRef = useRef(urlEmail);

  const [passcode, setPasscode] = useState("");
  const [email, setEmail] = useState(urlEmail);
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "otp">("email");
  const [resendSeconds, setResendSeconds] = useState(0);

  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const authConfig = useQuery({
    queryKey: ["auth-config"],
    queryFn: api.authConfig,
    retry: 1,
    staleTime: 60_000,
  });
  const bootstrap = useSelfBootstrap(
    Boolean(authConfig.data && authConfig.data.has_session_cookie !== false),
  );

  useEffect(() => {
    setCareMemberId(null);
  }, []);

  useEffect(() => {
    if (urlEmail !== prevUrlEmailRef.current) {
      prevUrlEmailRef.current = urlEmail;
      if (step === "email") setEmail(urlEmail);
    }
  }, [urlEmail, step]);

  useEffect(() => {
    if (step !== "otp" || resendSeconds <= 0) return;
    const timer = setTimeout(() => setResendSeconds((current) => Math.max(0, current - 1)), 1000);
    return () => clearTimeout(timer);
  }, [step, resendSeconds]);

  const finishLogin = async () => {
    setCareMemberId(null);
    clearPendingHandoff();
    queryClient.clear();
    let target: string;
    try {
      const fresh = await queryClient.fetchQuery({
        queryKey: ["bootstrap", "self"],
        queryFn: () => api.bootstrap(null),
      });
      target = defaultHomeRoute(fresh.me, isDesktopViewport());
    } catch {
      target = "/";
    }
    navigate(target, { replace: true });
  };

  const passcodeLogin = useMutation({
    mutationFn: () => api.login(passcode),
    onSuccess: finishLogin,
  });

  const startOtp = useMutation({
    mutationFn: (targetEmail: string) => api.startEmailOtp(targetEmail),
    onSuccess: (_res, targetEmail) => {
      setEmail(targetEmail);
      setCode("");
      setStep("otp");
      setResendSeconds(60);
    },
  });

  const resendOtp = useMutation({
    mutationFn: () => api.startEmailOtp(email.trim().toLowerCase()),
    onSuccess: () => {
      setResendSeconds(60);
    },
  });

  const verifyOtp = useMutation({
    mutationFn: () => api.verifyEmailOtp(email.trim().toLowerCase(), code),
    onSuccess: finishLogin,
  });

  if (bootstrap.data) {
    return <Navigate to={defaultHomeRoute(bootstrap.data.me, isDesktopViewport())} replace />;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const householdName = authConfig.data?.household_name ?? "拾光";

  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <Wordmark name={householdName} />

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

        {authConfig.data?.auth_mode === "passcode" && (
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

        {authConfig.data?.auth_mode === "email_otp" && step === "email" && (
          <form
            className="mt-8"
            onSubmit={(event) => {
              event.preventDefault();
              if (normalizedEmail && !startOtp.isPending) {
                verifyOtp.reset();
                resendOtp.reset();
                startOtp.mutate(normalizedEmail);
              }
            }}
          >
            <Label htmlFor="login-email" className="mb-2">
              邮箱
            </Label>
            <Input
              id="login-email"
              type="email"
              autoComplete="email"
              inputMode="email"
              autoFocus
              value={email}
              placeholder="name@example.com"
              className="h-11 bg-white/80 text-base"
              onChange={(event) => setEmail(event.target.value)}
            />
            {startOtp.isError && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {startOtp.error instanceof Error ? startOtp.error.message : "发送失败"}
              </p>
            )}
            <Button
              type="submit"
              variant="brand"
              size="lg"
              className="mt-4 w-full"
              disabled={!normalizedEmail || startOtp.isPending}
            >
              {startOtp.isPending ? <Spinner /> : "发送验证码"}
            </Button>
          </form>
        )}

        {authConfig.data?.auth_mode === "email_otp" && step === "otp" && (
          <form
            className="mt-8"
            onSubmit={(event) => {
              event.preventDefault();
              if (code.length === 6 && !verifyOtp.isPending) verifyOtp.mutate();
            }}
          >
            <div className="mb-4 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[13px] text-muted-foreground">
                {normalizedEmail}
              </span>
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto shrink-0 px-0"
                onClick={() => {
                  setStep("email");
                  setCode("");
                  verifyOtp.reset();
                  resendOtp.reset();
                  startOtp.reset();
                }}
              >
                更换邮箱
              </Button>
            </div>

            <Label htmlFor="login-otp" className="mb-2">
              验证码
            </Label>
            <OTPInput
              id="login-otp"
              maxLength={6}
              pattern="digits"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              value={code}
              onValueChange={setCode}
            >
              <OTPInputGroup>
                {OTP_SLOTS.map((index) => (
                  <OTPInputSlot key={index} index={index} />
                ))}
              </OTPInputGroup>
            </OTPInput>

            {(verifyOtp.isError || resendOtp.isError) && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {verifyOtp.isError
                  ? verifyOtp.error instanceof Error
                    ? verifyOtp.error.message
                    : "验证失败"
                  : resendOtp.error instanceof Error
                    ? resendOtp.error.message
                    : "发送失败"}
              </p>
            )}

            <Button
              type="submit"
              variant="brand"
              size="lg"
              className="mt-4 w-full"
              disabled={code.length !== 6 || verifyOtp.isPending}
            >
              {verifyOtp.isPending ? <Spinner /> : "进入"}
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-2 w-full text-muted-foreground"
              disabled={resendSeconds > 0 || resendOtp.isPending}
              onClick={() => resendOtp.mutate()}
            >
              {resendOtp.isPending ? (
                <Spinner />
              ) : resendSeconds > 0 ? (
                `重新发送（${resendSeconds}s）`
              ) : (
                "重新发送验证码"
              )}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
};
