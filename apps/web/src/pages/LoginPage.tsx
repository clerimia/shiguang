import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, KeyRound, Moon, Sparkles, Sun } from "lucide-react";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { LogoMark, Spinner } from "../components/ui";

const PRINCIPLES = [
  { icon: Sun, title: "零打扰捕获", text: "写下就落库，不唤醒来回折腾的 AI。" },
  { icon: Sparkles, title: "一条连续对话", text: "没有会话列表，长活拆进后台任务。" },
  { icon: Moon, title: "夜里安静整理", text: "Dreaming 提纯记忆，无事便保持静默。" },
] as const;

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
    <div className="relative min-h-dvh overflow-hidden">
      <div className="pointer-events-none absolute -top-40 -right-32 size-[34rem] rounded-full bg-[radial-gradient(circle,rgba(233,203,163,0.55),transparent_65%)]" />
      <div className="pointer-events-none absolute -bottom-52 -left-32 size-[32rem] rounded-full bg-[radial-gradient(circle,rgba(196,205,183,0.4),transparent_66%)]" />

      <div className="relative mx-auto grid min-h-dvh max-w-6xl items-center gap-12 px-6 py-12 lg:grid-cols-[1.05fr_0.95fr] lg:px-10">
        <section className="animate-rise max-w-xl">
          <div className="flex items-center gap-3">
            <LogoMark size={40} />
            <div>
              <div className="font-display text-[26px] font-semibold tracking-[0.16em] text-ink">
                拾光
              </div>
              <div className="text-[10px] tracking-[0.3em] text-ink-faint uppercase">
                ShiGuang · Always-on Personal Agent
              </div>
            </div>
          </div>

          <h1 className="font-display mt-12 text-[40px] leading-[1.25] font-semibold text-ink sm:text-[52px]">
            把生活与灵感的碎片，
            <br />
            交给一段<span className="text-amber">会记得的光</span>。
          </h1>
          <p className="mt-6 max-w-lg text-[15px] leading-7 text-ink-mute">
            拾光是一条零打扰的时光回廊，也是一位常驻的个人智能体。它不抢你的注意力，
            只在你需要时，把散落的念头整理成可以继续的行动。
          </p>

          <div className="mt-12 grid gap-4 sm:grid-cols-3">
            {PRINCIPLES.map((item) => (
              <div
                key={item.title}
                className="rounded-2xl border border-line/70 bg-paper-card/50 p-4"
              >
                <item.icon size={17} className="text-amber" />
                <div className="mt-3 text-sm font-medium text-ink">{item.title}</div>
                <p className="mt-1 text-[11px] leading-5 text-ink-mute">{item.text}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="animate-rise mx-auto w-full max-w-md [animation-delay:120ms]">
          <div className="card p-7 sm:p-8">
            <div className="flex items-center gap-2 text-[11px] tracking-[0.2em] text-ink-mute uppercase">
              <KeyRound size={13} className="text-amber" />
              私人口令
            </div>
            <h2 className="font-display mt-3 text-2xl font-semibold text-ink">回到你的时光里</h2>
            <p className="mt-2 text-sm leading-6 text-ink-mute">
              这是一个单人空间。输入口令后，所有记忆与对话都只属于你。
            </p>

            <form
              className="mt-7"
              onSubmit={(event) => {
                event.preventDefault();
                if (passcode.trim()) login.mutate();
              }}
            >
              <label className="label" htmlFor="passcode">
                登录口令
              </label>
              <input
                id="passcode"
                type="password"
                autoFocus
                autoComplete="current-password"
                className="input py-3 text-base tracking-widest"
                placeholder="••••••••"
                value={passcode}
                onChange={(event) => setPasscode(event.target.value)}
              />
              {login.isError && (
                <p className="mt-2 text-xs text-clay">
                  {login.error instanceof Error ? login.error.message : "登录失败"}
                </p>
              )}
              <button
                type="submit"
                disabled={!passcode.trim() || login.isPending}
                className="btn-primary mt-5 w-full py-3"
              >
                {login.isPending ? (
                  <Spinner />
                ) : (
                  <>
                    进入拾光 <ArrowRight size={16} />
                  </>
                )}
              </button>
            </form>

            <div className="mt-6 flex items-center justify-between border-t border-line/70 pt-4 text-[11px] text-ink-faint">
              <span>单人 · 私密 · 常驻</span>
              <span className="tracking-[0.16em]">EST. 2026</span>
            </div>
          </div>
          <p className="mt-5 text-center text-[11px] leading-5 text-ink-faint">
            口令由服务端环境变量{" "}
            <code className="rounded bg-paper-deep px-1 py-0.5">APP_PASSCODE</code>{" "}
            配置，不会上传到浏览器之外。
          </p>
        </section>
      </div>
    </div>
  );
};
