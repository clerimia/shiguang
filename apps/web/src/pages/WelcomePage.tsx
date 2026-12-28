import type { AvatarRef, Bootstrap, OnboardingCompleteRequest } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { BotAvatar, BotAvatarPicker, SunWaterMark } from "@/components/BotAvatar";
import { MemoryImportDialog } from "@/components/MemoryImportDialog";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiRequestError } from "@/lib/api";
import { authErrorStatus, useBootstrap } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { settingsKeys } from "./settings/sections";
import { Status } from "./settings/SettingsUi";
import {
  BASE_TOPICS,
  BOT_NAME_POOL,
  buildProfileDraftMd,
  clearStoredInstallationId,
  dedupeInterests,
  isUntouchedSeedProfile,
  MAX_BIO_LENGTH,
  MAX_INTERESTS,
  MAX_INTEREST_LENGTH,
  MAX_NAME_LENGTH,
  normalizeInterest,
  parseProfileDraftMd,
  randomItemExcluding,
  TOPIC_GRAPH,
} from "./welcome/data";
import { MachineStep } from "./welcome/MachineStep";
import { ModelStep } from "./welcome/ModelStep";

type StepId = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

const WelcomeSplash = () => (
  <div className="today-panel flex min-h-dvh items-center justify-center rounded-none">
    <SunWaterMark size={84} />
  </div>
);

const WelcomeBootError = ({ onRetry }: { onRetry: () => void }) => (
  <div className="today-panel flex min-h-dvh flex-col items-center justify-center gap-4 rounded-none px-6 text-center">
    <SunWaterMark size={72} />
    <h1 className="text-base font-medium text-heading">无法连接服务</h1>
    <Button variant="secondary" onClick={onRetry}>
      重试
    </Button>
  </div>
);

const sameAvatar = (a?: AvatarRef | null, b?: AvatarRef | null): boolean =>
  a?.kind === b?.kind && a?.id === b?.id;

function WelcomeFlow({ bootstrap, isReview }: { bootstrap: Bootstrap; isReview: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [visited, setVisited] = useState<StepId[]>([0]);
  const step = visited[visited.length - 1] ?? 0;

  const [ownerName, setOwnerName] = useState(bootstrap.owner.display_name);
  const [botName, setBotName] = useState(bootstrap.bot.name.trim() || "拾光");
  const [avatar, setAvatar] = useState<AvatarRef>(
    bootstrap.bot.avatar ?? { kind: "preset", id: "sky-1" },
  );
  const [avatarUrl, setAvatarUrl] = useState<string | null>(bootstrap.bot.avatar_url);

  const [interests, setInterests] = useState<string[]>([]);
  const [customTopics, setCustomTopics] = useState<string[]>([]);
  const [bio, setBio] = useState("");
  const [addTopicOpen, setAddTopicOpen] = useState(false);
  const [newTopicText, setNewTopicText] = useState("");
  const [topicNotice, setTopicNotice] = useState("");
  const [importOpen, setImportOpen] = useState(false);

  const [modelReadyOnce, setModelReadyOnce] = useState(false);
  const [hasMachineConn, setHasMachineConn] = useState(false);

  const [profileBaseline, setProfileBaseline] = useState<{
    version: number;
    mode: "initialize" | "preserve";
  } | null>(null);
  const [profileManualMd, setProfileManualMd] = useState<string | null>(null);
  const [profileEditing, setProfileEditing] = useState(false);
  const [profileEditError, setProfileEditError] = useState("");
  const [profileConflict, setProfileConflict] = useState(false);
  const [upstreamChangedSinceManual, setUpstreamChangedSinceManual] = useState(false);

  const [skipDialogOpen, setSkipDialogOpen] = useState(false);
  const topicRefs = useRef(new Map<string, HTMLButtonElement | null>());

  const modelQuery = useQuery({
    queryKey: settingsKeys.model,
    queryFn: api.modelConfig,
    retry: false,
  });

  const memoryTreeQuery = useQuery({
    queryKey: ["memories"],
    queryFn: api.memoryTree,
    enabled: importOpen || step === 3,
  });

  const profileQuery = useQuery({
    queryKey: ["memory", "PROFILE.md"],
    queryFn: () => api.memoryFile("PROFILE.md"),
    enabled: isReview || step >= 6,
    retry: false,
  });

  const serverProfile =
    profileQuery.isSuccess && profileQuery.fetchStatus === "idle" ? profileQuery.data : undefined;
  const serverMode = isUntouchedSeedProfile(serverProfile) ? "initialize" : "preserve";
  const profileNeedsReview =
    profileConflict ||
    Boolean(
      serverProfile &&
      profileBaseline &&
      (serverProfile.version !== profileBaseline.version || serverMode !== profileBaseline.mode),
    );

  useEffect(() => {
    if (isReview || profileBaseline || !serverProfile) return;
    setProfileBaseline({ version: serverProfile.version, mode: serverMode });
  }, [isReview, profileBaseline, serverProfile, serverMode]);

  useEffect(() => {
    if (!isReview && step === 7 && profileNeedsReview) {
      setVisited((prev) => prev.slice(0, -1));
    }
  }, [isReview, profileNeedsReview, step]);

  const generatedProfileMd = useMemo(
    () => buildProfileDraftMd({ bio, interests }),
    [bio, interests],
  );
  const activeProfileMd = profileManualMd ?? generatedProfileMd;
  const parsedProfilePreview = useMemo(
    () => parseProfileDraftMd(activeProfileMd),
    [activeProfileMd],
  );

  const profileCanContinue =
    Boolean(serverProfile) &&
    profileBaseline !== null &&
    !profileNeedsReview &&
    (profileBaseline.mode === "preserve" || parsedProfilePreview.ok);

  const displayOwner = ownerName.trim() || "你";
  const displayBot = botName.trim() || "拾光";
  const modelReady = modelReadyOnce || modelQuery.data?.availability === "ready";

  const pushStep = (next: StepId) => {
    setVisited((prev) => (prev[prev.length - 1] === next ? prev : [...prev, next]));
    window.scrollTo?.(0, 0);
  };

  const goBack = () => {
    setVisited((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
    window.scrollTo?.(0, 0);
  };

  const goBackToStep = (target: StepId) => {
    setVisited((prev) => {
      const idx = prev.indexOf(target);
      return idx >= 0 ? prev.slice(0, idx + 1) : [...prev, target];
    });
    window.scrollTo?.(0, 0);
  };

  const markUpstreamChanged = () => {
    if (profileManualMd !== null) {
      setUpstreamChangedSinceManual(true);
    }
  };

  const toggleTopic = (topic: string) => {
    const normalized = normalizeInterest(topic);
    if (!normalized) return;
    setInterests((prev) => {
      if (prev.includes(normalized)) {
        setTopicNotice("");
        markUpstreamChanged();
        return prev.filter((item) => item !== normalized);
      }
      if (prev.length >= MAX_INTERESTS) {
        setTopicNotice(`已选 ${MAX_INTERESTS} 项，可先取消一项。`);
        return prev;
      }
      setTopicNotice("");
      markUpstreamChanged();
      return [...prev, normalized];
    });
    requestAnimationFrame(() => {
      topicRefs.current.get(normalized)?.focus({ preventScroll: true });
    });
  };

  const addCustomTopic = () => {
    const normalized = normalizeInterest(newTopicText);
    setNewTopicText("");
    setAddTopicOpen(false);
    if (!normalized) return;
    if (interests.includes(normalized)) return;
    if (interests.length >= MAX_INTERESTS) {
      setTopicNotice(`已选 ${MAX_INTERESTS} 项，可先取消一项。`);
      return;
    }
    setCustomTopics((prev) => (prev.includes(normalized) ? prev : [...prev, normalized]));
    setInterests((prev) => dedupeInterests([...prev, normalized]));
    setTopicNotice("");
    markUpstreamChanged();
  };

  const skipAll = useMutation({
    mutationFn: () => api.completeOnboarding({ action: "skip" }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(["bootstrap"], updated);
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      navigate("/chat", { replace: true });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "操作失败", "error"),
  });

  const complete = useMutation({
    mutationFn: (profile: Extract<OnboardingCompleteRequest, { action: "complete" }>["profile"]) =>
      api.completeOnboarding({
        action: "complete",
        user_display_name: ownerName.trim(),
        bot_name: displayBot,
        avatar,
        profile,
      }),
    onSuccess: async (updated) => {
      clearStoredInstallationId();
      queryClient.setQueryData(["bootstrap"], updated);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["bootstrap"] }),
        queryClient.invalidateQueries({ queryKey: ["memories"] }),
        queryClient.invalidateQueries({ queryKey: ["memory"] }),
      ]);
      navigate("/chat", { replace: true });
    },
    onError: (err) => {
      if (err instanceof ApiRequestError && err.status === 409 && err.code === "VERSION_CONFLICT") {
        setProfileConflict(true);
        void profileQuery.refetch();
        return;
      }
      toast(err instanceof Error ? err.message : "保存失败", "error");
    },
  });

  const reviewProfileChanged =
    ownerName.trim() !== bootstrap.owner.display_name ||
    displayBot !== bootstrap.bot.name ||
    !sameAvatar(avatar, bootstrap.bot.avatar);

  const saveReviewBasics = useMutation({
    mutationFn: () =>
      api.updateGeneralSettings({
        owner_display_name: ownerName.trim(),
        bot_name: displayBot,
        avatar,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      toast("已保存", "success");
    },
    onError: (err) => toast(err instanceof Error ? err.message : "保存失败", "error"),
  });

  const visibleTopics = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (t: string) => {
      if (!seen.has(t)) {
        seen.add(t);
        ordered.push(t);
      }
    };
    for (const base of BASE_TOPICS) {
      add(base);
      if (interests.includes(base)) {
        for (const rel of TOPIC_GRAPH[base] ?? []) add(rel);
      }
    }
    for (const custom of customTopics) add(custom);
    for (const selected of interests) add(selected);
    return ordered;
  }, [interests, customTopics]);

  const handleProfileMdChange = (nextMd: string) => {
    setProfileManualMd(nextMd);
    const parsed = parseProfileDraftMd(nextMd);
    if (!parsed.ok) {
      setProfileEditError(parsed.error);
      return;
    }
    setProfileEditError("");
    setUpstreamChangedSinceManual(false);
    setBio(parsed.introduction);
    setInterests(parsed.interests);
    const customAdditions = parsed.interests.filter(
      (item) =>
        !BASE_TOPICS.includes(item) && !Object.values(TOPIC_GRAPH).some((g) => g.includes(item)),
    );
    if (customAdditions.length > 0) {
      setCustomTopics((prev) => [...new Set([...prev, ...customAdditions])]);
    }
  };

  const advance = () => {
    if (step === 0) {
      if (!ownerName.trim()) return;
      pushStep(1);
      return;
    }
    if (step === 1) {
      setBotName(displayBot);
      pushStep(2);
      return;
    }
    if (step === 2) {
      pushStep(3);
      return;
    }
    if (step === 3) {
      if (!isReview && modelReady) {
        pushStep(5);
      } else {
        pushStep(4);
      }
      return;
    }
    if (step === 4) {
      pushStep(5);
      return;
    }
    if (step === 5) {
      pushStep(6);
      return;
    }
    if (step === 6 && (isReview || profileCanContinue)) {
      pushStep(7);
      return;
    }
    if (step === 7) {
      if (isReview) {
        navigate("/settings?section=general", { replace: true });
        return;
      }
      if (!profileCanContinue || !profileBaseline) return;
      complete.mutate(
        profileBaseline.mode === "initialize"
          ? {
              mode: "initialize",
              expected_version: profileBaseline.version,
              content_md: activeProfileMd,
            }
          : { mode: "preserve" },
      );
    }
  };

  const primaryLabel =
    step === 3
      ? interests.length > 0 || bio.trim()
        ? "继续"
        : "跳过这一步"
      : step === 5
        ? hasMachineConn
          ? "继续"
          : "以后再说"
        : step === 7
          ? isReview
            ? "返回设置"
            : "开始"
          : "继续";

  const primaryDisabled =
    complete.isPending ||
    skipAll.isPending ||
    (step === 0 && !ownerName.trim()) ||
    (step >= 6 && !isReview && !profileCanContinue);

  return (
    <div className="today-panel flex min-h-dvh flex-col rounded-none text-foreground">
      <header className="mx-auto flex w-full max-w-[1500px] items-center justify-between gap-2 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3 sm:px-8">
        <div>
          {visited.length > 1 && (
            <button
              type="button"
              aria-label="返回"
              disabled={complete.isPending || skipAll.isPending}
              onClick={goBack}
              className="glass-panel flex size-10 items-center justify-center rounded-full text-heading transition-colors hover:bg-white/60 disabled:opacity-45"
            >
              <ChevronLeft size={20} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {isReview ? (
            <Link
              to="/settings?section=general"
              className="inline-flex min-h-9 items-center rounded-full px-3 text-sm text-foreground hover:bg-white/45"
            >
              返回设置
            </Link>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={complete.isPending || skipAll.isPending}
              onClick={() => setSkipDialogOpen(true)}
            >
              跳过初见
            </Button>
          )}
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[540px] flex-1 flex-col justify-center px-6 pt-4 pb-8">
        {step === 0 && (
          <section className="animate-fade">
            <SunWaterMark size={104} className="mb-7 -ml-3" />
            <h1 className="text-[clamp(28px,4vw,40px)] leading-[1.48] font-normal tracking-[0.02em] wrap-anywhere text-heading">
              嗨，初次见面。
              <br />
              我怎么称呼你？
            </h1>
            <input
              aria-label="你的称呼"
              autoComplete="off"
              autoFocus
              maxLength={MAX_NAME_LENGTH}
              placeholder="你的名字"
              value={ownerName}
              onChange={(event) => setOwnerName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && ownerName.trim()) {
                  advance();
                }
              }}
              className="mt-12 ml-auto block w-full max-w-[86%] border-b border-wire bg-transparent px-0 pt-1 pb-2.5 text-right text-[clamp(26px,3.6vw,36px)] leading-[1.35] font-normal text-heading outline-none placeholder:text-foreground/45 focus:border-info"
            />
          </section>
        )}

        {step === 1 && (
          <section className="animate-fade">
            <SunWaterMark size={104} className="mb-7 -ml-3" />
            <h1 className="text-[clamp(28px,4vw,40px)] leading-[1.48] font-normal tracking-[0.02em] wrap-anywhere text-heading">
              {displayOwner}，很高兴认识你。
              <br />
              你想怎么叫我？
            </h1>
            <input
              aria-label="助手名字"
              autoComplete="off"
              autoFocus
              maxLength={MAX_NAME_LENGTH}
              value={botName}
              onChange={(event) => setBotName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  advance();
                }
              }}
              className="mt-12 ml-auto block w-full max-w-[86%] border-b border-wire bg-transparent px-0 pt-1 pb-2.5 text-right text-[clamp(26px,3.6vw,36px)] leading-[1.35] font-normal text-heading outline-none placeholder:text-foreground/45 focus:border-info"
            />
          </section>
        )}

        {step === 2 && (
          <section className="animate-fade">
            <h1 className="mb-8 text-center text-[clamp(25px,3.2vw,32px)] leading-[1.45] font-normal wrap-anywhere text-heading">
              给{displayBot}挑个头像吧。
            </h1>
            <BotAvatarPicker
              layout="welcome"
              value={avatar}
              previewUrl={avatarUrl}
              onChange={(nextAvatar, nextUrl) => {
                setAvatar(nextAvatar);
                setAvatarUrl(nextUrl);
              }}
            />
          </section>
        )}

        {step === 3 && (
          <section className="animate-fade">
            <h1 className="text-[clamp(25px,3.2vw,32px)] leading-[1.48] font-normal wrap-anywhere text-heading">
              最近什么事，
              <br />
              让你一聊就停不下来？
            </h1>

            <div className="mt-6 flex flex-wrap justify-start gap-2 sm:justify-center">
              {visibleTopics.map((topic) => {
                const selected = interests.includes(topic);
                const isBase = BASE_TOPICS.includes(topic);
                return (
                  <button
                    key={topic}
                    ref={(el) => {
                      topicRefs.current.set(topic, el);
                    }}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleTopic(topic)}
                    className={cn(
                      "min-h-[42px] rounded-full px-4 py-2 text-[14px] font-normal wrap-anywhere transition-colors outline-none focus-visible:ring-2 focus-visible:ring-info",
                      selected
                        ? "bg-primary text-primary-foreground"
                        : isBase
                          ? "bg-white/50 text-heading hover:bg-white/75"
                          : "bg-brand-soft text-heading hover:bg-white/80",
                    )}
                  >
                    {topic}
                  </button>
                );
              })}
              <button
                type="button"
                disabled={interests.length >= MAX_INTERESTS}
                onClick={() => setAddTopicOpen(true)}
                className="min-h-[42px] rounded-full bg-white/50 px-4 py-2 text-[14px] font-normal text-heading transition-colors outline-none hover:bg-white/75 focus-visible:ring-2 focus-visible:ring-info disabled:opacity-45"
              >
                ＋ 自己添加
              </button>
            </div>

            <div role="status" className="mt-2 min-h-5 text-xs text-warm-ink">
              {topicNotice}
            </div>

            <Collapsible defaultOpen={Boolean(bio)} className="mt-2">
              <CollapsibleTrigger className="py-2 text-sm text-foreground hover:text-heading">
                <ChevronDown
                  size={15}
                  className="transition-transform group-data-[open]:rotate-180"
                />
                还有什么想让我知道的？
              </CollapsibleTrigger>
              <CollapsiblePanel className="space-y-3 pt-2">
                <Textarea
                  rows={2}
                  maxLength={MAX_BIO_LENGTH}
                  aria-label="自我介绍"
                  placeholder={`写给${displayBot}的一句话`}
                  value={bio}
                  onChange={(event) => {
                    setBio(event.target.value);
                    markUpstreamChanged();
                  }}
                />
                <Button
                  variant="link"
                  size="sm"
                  className="px-0 text-info"
                  onClick={() => setImportOpen(true)}
                >
                  导入记忆
                </Button>
              </CollapsiblePanel>
            </Collapsible>
          </section>
        )}

        {step === 4 && (
          <section className="animate-fade">
            <BotAvatar
              avatar={avatar}
              avatarUrl={avatarUrl}
              name={displayBot}
              size={68}
              className="mb-6"
            />
            <h1 className="text-[clamp(25px,3.2vw,32px)] leading-[1.45] font-normal text-heading">
              连接模型
            </h1>
            <ModelStep
              onReady={() => {
                setModelReadyOnce(true);
              }}
            />
          </section>
        )}

        {step === 5 && (
          <section className="animate-fade">
            <BotAvatar
              avatar={avatar}
              avatarUrl={avatarUrl}
              name={displayBot}
              size={68}
              className="mb-6"
            />
            <h1 className="text-[clamp(25px,3.2vw,32px)] leading-[1.45] font-normal text-heading">
              连接你的 Linux 电脑
            </h1>
            <MachineStep botName={displayBot} onHasConnection={setHasMachineConn} />
          </section>
        )}

        {step === 6 && (
          <section className="animate-fade">
            <BotAvatar
              avatar={avatar}
              avatarUrl={avatarUrl}
              name={displayBot}
              size={68}
              className="mb-6"
            />
            <h1 className="text-[clamp(25px,3.2vw,32px)] leading-[1.45] font-normal wrap-anywhere text-heading">
              {ownerName.trim() ? `${displayOwner}，` : ""}这是我刚认识的你。
            </h1>

            {!isReview && profileNeedsReview && (
              <div
                role="alert"
                className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <Status tone="error">PROFILE.md 已被其他操作更新</Status>
                {serverProfile && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      setProfileBaseline({ version: serverProfile.version, mode: serverMode });
                      setProfileConflict(false);
                    }}
                  >
                    {serverMode === "initialize" ? "重新核对" : "保留现有画像"}
                  </Button>
                )}
              </div>
            )}

            <div className="today-card mt-6 space-y-3 rounded-[24px] p-6 wrap-anywhere">
              {profileQuery.isPending ? (
                <div className="flex justify-center py-6">
                  <Spinner />
                </div>
              ) : isReview || profileBaseline?.mode === "preserve" ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[18px] font-medium text-heading">我对你的了解</h2>
                    {!isReview && <Status tone="info">将保留已有画像</Status>}
                  </div>
                  <p className="text-sm leading-6 whitespace-pre-wrap text-foreground">
                    {profileQuery.data?.content_md.trim() || "暂无内容"}
                  </p>
                  <Link
                    to="/memories?path=PROFILE.md"
                    className="inline-block pt-1 text-sm text-info hover:underline"
                  >
                    前往记忆页编辑
                  </Link>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-[18px] font-medium text-heading">我对你的了解</h2>
                    {upstreamChangedSinceManual && (
                      <div className="flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setProfileManualMd(null);
                            setProfileEditError("");
                            setUpstreamChangedSinceManual(false);
                          }}
                        >
                          按新兴趣更新
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => setUpstreamChangedSinceManual(false)}
                        >
                          保留手改
                        </Button>
                      </div>
                    )}
                  </div>

                  {profileEditing ? (
                    <div className="space-y-2">
                      <Textarea
                        aria-label="初步了解内容"
                        rows={9}
                        spellCheck={false}
                        value={activeProfileMd}
                        onChange={(event) => handleProfileMdChange(event.target.value)}
                        className="border-0 bg-transparent p-0 font-mono text-[13px] leading-6 shadow-none focus-visible:ring-0"
                      />
                      {profileEditError && (
                        <p role="alert" className="text-xs text-destructive">
                          {profileEditError}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2 text-[15px] leading-7 text-foreground">
                      <p>{ownerName.trim() ? `我会叫你${displayOwner}。` : "我们刚刚认识。"}</p>
                      {interests.length > 0 && (
                        <p>你告诉我，最近你对{interests.join("、")}感兴趣。</p>
                      )}
                      {bio.trim() && <p className="whitespace-pre-wrap">{bio.trim()}</p>}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-4 pt-1">
                    <Button
                      variant="link"
                      size="sm"
                      className="px-0 text-info"
                      onClick={() => setProfileEditing((prev) => !prev)}
                    >
                      {profileEditing ? "完成编辑" : "直接编辑内容"}
                    </Button>
                    <Button
                      variant="link"
                      size="sm"
                      className="px-0 text-info"
                      onClick={() => goBackToStep(3)}
                    >
                      修改兴趣与自述
                    </Button>
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {step === 7 && (
          <section className="animate-fade">
            <BotAvatar
              avatar={avatar}
              avatarUrl={avatarUrl}
              name={displayBot}
              size={76}
              className="mb-7"
            />
            <h1 className="text-[clamp(28px,4vw,40px)] leading-[1.48] font-normal tracking-[0.02em] wrap-anywhere text-heading">
              {ownerName.trim() ? (
                <>
                  {displayOwner}，
                  <br />
                </>
              ) : null}
              {isReview ? "随时可以在这里再看一遍。" : "我们从今天开始吧。"}
            </h1>
            {isReview && reviewProfileChanged && (
              <div className="mt-6">
                <Button
                  variant="secondary"
                  disabled={saveReviewBasics.isPending || !ownerName.trim()}
                  onClick={() => saveReviewBasics.mutate()}
                >
                  {saveReviewBasics.isPending && <Spinner />}
                  保存名称与头像
                </Button>
              </div>
            )}
          </section>
        )}

        {step >= 6 &&
          profileQuery.fetchStatus === "idle" &&
          !profileQuery.isPending &&
          !serverProfile && (
            <div
              role="alert"
              className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm"
            >
              <Status tone="error">无法读取 PROFILE.md</Status>
              <Button variant="secondary" size="xs" onClick={() => void profileQuery.refetch()}>
                重试
              </Button>
            </div>
          )}
      </main>

      <footer className="mx-auto w-full max-w-[540px] px-6 pt-2 pb-[max(2.5rem,calc(env(safe-area-inset-bottom)+1.5rem))] text-center">
        {step === 1 && (
          <button
            type="button"
            onClick={() => setBotName(randomItemExcluding(BOT_NAME_POOL, botName))}
            className="mb-2.5 min-h-10 rounded-full px-4 text-[15px] text-muted-foreground transition-colors hover:bg-white/40 hover:text-heading"
          >
            换一个名字
          </button>
        )}
        {step === 4 && (
          <button
            type="button"
            onClick={() => pushStep(5)}
            className="mb-2.5 min-h-10 rounded-full px-4 text-[15px] text-muted-foreground transition-colors hover:bg-white/40 hover:text-heading"
          >
            稍后设置
          </button>
        )}
        <button
          type="button"
          disabled={primaryDisabled}
          onClick={advance}
          className="flex min-h-[54px] w-full items-center justify-center gap-2 rounded-full bg-white text-[16px] font-medium text-heading shadow-soft transition-colors hover:bg-modal-surface disabled:cursor-default disabled:opacity-48"
        >
          {(complete.isPending || (!isReview && step >= 6 && profileQuery.isFetching)) && (
            <Spinner />
          )}
          {primaryLabel}
        </button>
      </footer>

      {addTopicOpen && (
        <Modal
          open
          size="sm"
          title="想聊点什么？"
          onClose={() => setAddTopicOpen(false)}
          footer={
            <Button variant="brand" disabled={!newTopicText.trim()} onClick={addCustomTopic}>
              添加
            </Button>
          }
        >
          <Input
            autoFocus
            maxLength={MAX_INTEREST_LENGTH}
            aria-label="一个话题"
            placeholder="一个话题"
            value={newTopicText}
            onChange={(event) => setNewTopicText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                addCustomTopic();
              }
            }}
          />
        </Modal>
      )}

      {importOpen && (
        <MemoryImportDialog
          folders={memoryTreeQuery.data?.folders ?? []}
          onClose={() => setImportOpen(false)}
          onImported={() => {
            void queryClient.invalidateQueries({ queryKey: ["memories"] });
          }}
        />
      )}

      <ConfirmDialog
        open={skipDialogOpen}
        variant="brand"
        title="跳过初见？"
        description="不再自动出现。之后可从设置重新进入。"
        confirmLabel="跳过"
        pending={skipAll.isPending}
        onClose={() => setSkipDialogOpen(false)}
        onConfirm={() => skipAll.mutate()}
      />
    </div>
  );
}

export const WelcomePage = () => {
  const [searchParams] = useSearchParams();
  const isReview = searchParams.get("mode") === "review";
  const bootstrap = useBootstrap();

  if (bootstrap.isPending) return <WelcomeSplash />;
  if (bootstrap.isError) {
    if (authErrorStatus(bootstrap.error) === 401) return <Navigate to="/login" replace />;
    return <WelcomeBootError onRetry={() => void bootstrap.refetch()} />;
  }
  if (!isReview && bootstrap.data.onboarding_status !== "pending") {
    return <Navigate to="/chat" replace />;
  }

  return <WelcomeFlow bootstrap={bootstrap.data} isReview={isReview} />;
};
