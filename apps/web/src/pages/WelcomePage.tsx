import {
  buildProfileMarkdown,
  type ModelConfigUpdate,
  type ModelProvider,
  type OnboardingCompleteRequest,
  type AvatarSelection,
  parseProfileMarkdown,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { ChevronLeft, ChevronRight, ImagePlus, Shuffle, Sun } from "lucide-react";
import { settingsKeys } from "./settings/sections";
import { useEffect, useRef, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { MemoryImportDialog } from "@/components/MemoryImportDialog";
import { ConfirmDialog } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ApiRequestError, api } from "@/lib/api";
import { authErrorStatus, useBootstrap } from "@/lib/auth";
import { useMachineTicketLauncher } from "@/lib/machine-onboarding-session";
import { queryKeys } from "@/lib/query-keys";
import { useToast } from "@/components/toast";
import { MachineInstallationDialog } from "./settings/MachineInstallationDialog";

const TOPICS = [
  "摄影",
  "人工智能",
  "美食",
  "旅行",
  "阅读",
  "独立开发",
  "电影",
  "运动",
  "音乐",
  "宠物",
  "理财",
  "艺术",
  "生活",
  "科学",
  "游戏",
  "职业成长",
];

const AVATARS = [
  "小狐",
  "黑猫",
  "白兔",
  "小犬",
  "小熊",
  "小鸟",
  "山间",
  "海湾",
  "云霞",
  "林间",
  "暮色",
  "初阳",
];
const DEFAULT_BOT_NAME = "拾光";

const profileText = (value: string): string =>
  value
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_#>]/g, "")
    .replace(/\[/g, "")
    .replace(/\]/g, "")
    .trim();

type Draft = {
  ownerName: string;
  botName: string;
  avatar: AvatarSelection;
  avatarUrl: string | null;
  interests: string[];
  bio: string;
  profileText: string;
  profileVersion: number;
  profileMode: "initialize" | "preserve";
  modelConnected: boolean;
  machineRole?: "primary" | "server";
};

const makeProfile = (draft: Pick<Draft, "interests" | "bio">) =>
  buildProfileMarkdown({
    introduction: draft.bio.replace(/[\r\n]+/g, " "),
    interests: draft.interests,
  });

const avatarId = (avatar: AvatarSelection): string => avatar.id;

function AvatarMark({
  avatar,
  avatarUrl,
  size = "large",
}: {
  avatar: AvatarSelection;
  avatarUrl?: string | null;
  size?: "large" | "small";
}) {
  const label =
    avatar.kind === "preset" ? (AVATARS[Number(avatar.id) % AVATARS.length] ?? "拾光") : "自选头像";
  return avatar.kind === "upload" && avatarUrl ? (
    <img
      src={avatarUrl}
      alt={label}
      className={
        size === "large" ? "size-24 rounded-full object-cover" : "size-9 rounded-full object-cover"
      }
    />
  ) : (
    <span
      aria-label={label}
      className={`inline-flex items-center justify-center rounded-full bg-warm-soft text-warm-ink ${size === "large" ? "size-24 text-3xl" : "size-9 text-base"}`}
    >
      {avatar.kind === "preset" ? (
        <Sun aria-hidden size={size === "large" ? 36 : 18} />
      ) : (
        <ImagePlus aria-hidden size={size === "large" ? 32 : 16} />
      )}
    </span>
  );
}

function WelcomeHeader({
  screen,
  onBack,
  onSkip,
  skipLabel = "跳过初见",
  disabled = false,
}: {
  screen: number;
  onBack: () => void;
  onSkip: () => void;
  skipLabel?: string;
  disabled?: boolean;
}) {
  return (
    <header className="safe-bottom flex items-center justify-between gap-3 px-4 pt-4 sm:px-8">
      <div className="size-10">
        {screen > 0 && (
          <Button variant="ghost" size="icon" aria-label="返回" onClick={onBack}>
            <ChevronLeft />
          </Button>
        )}
      </div>
      <span className="text-sm text-muted-foreground">{screen + 1} / 8</span>
      <Button variant="ghost" aria-label={skipLabel} disabled={disabled} onClick={onSkip}>
        {skipLabel}
      </Button>
    </header>
  );
}

function ModelStep({
  onConnected,
  onContinue,
}: {
  onConnected: () => void;
  onContinue: () => void;
}) {
  const { toast } = useToast();
  const query = useQuery({
    queryKey: settingsKeys.model,
    queryFn: api.modelConfig,
    retry: false,
    enabled: false,
  });
  const config = query.data;
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  useEffect(() => {
    if (!config) return;
    setProvider(config.provider === "mock" ? "" : config.provider);
    setBaseUrl(config.base_url);
    setModel(config.model);
  }, [config]);
  const test = useMutation({
    mutationFn: async () => {
      const draft: ModelConfigUpdate = {
        provider: provider ? (provider as ModelProvider) : undefined,
        base_url: baseUrl || undefined,
        model,
        ...(key ? { api_key: key } : {}),
      };
      const result = await api.testModel(draft);
      if (result.ok && (key || provider || model)) await api.updateModelConfig(draft);
      return result;
    },
    onSuccess: (result) => {
      if (result.ok) onConnected();
      else toast(result.error ?? "连接失败", "error");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "连接失败", "error"),
  });
  if (
    config?.availability === "ready" &&
    config.configured &&
    config.provider !== "mock" &&
    !query.isError
  ) {
    return (
      <div className="space-y-6">
        <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
        <h1 className="text-3xl font-normal text-heading">连接模型</h1>
        <p role="status" className="text-sm text-success">
          ● 连接正常
        </p>
        <Button variant="secondary" onClick={() => onConnected()}>
          继续
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
      <h1 className="text-3xl font-normal text-heading">连接模型</h1>
      <div className="space-y-3">
        <label className="block text-sm text-muted-foreground">
          服务商
          <Input
            aria-label="服务商"
            value={provider}
            onValueChange={setProvider}
            placeholder="openai"
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          API Key
          <Input
            aria-label="API Key"
            type="password"
            autoComplete="off"
            value={key}
            onValueChange={setKey}
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          端点
          <Input
            aria-label="模型端点"
            value={baseUrl}
            onValueChange={setBaseUrl}
            placeholder="https://api.openai.com/v1"
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          模型
          <Input aria-label="模型" value={model} onValueChange={setModel} placeholder="模型名称" />
        </label>
      </div>
      {query.error && (
        <p role="alert" className="text-sm text-destructive">
          无法读取模型设置
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="brand" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? "测试中" : "测试并连接"}
        </Button>
        <Button variant="secondary" onClick={() => onContinue?.()}>
          稍后设置
        </Button>
      </div>
    </div>
  );
}

function MachineStep({ onSelected }: { onSelected: (role: "primary" | "server") => void }) {
  const installer = useMachineTicketLauncher();
  const nodes = useQuery({
    queryKey: queryKeys.welcomeMachines,
    queryFn: api.listMachines,
    retry: false,
  });
  const install = (role: "primary" | "server") => {
    installer.launch({ role }, () => onSelected(role));
  };
  const targetRole =
    installer.target && !("node" in installer.target) ? installer.target.role : null;
  return (
    <div className="space-y-6">
      <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
      <h1 className="text-3xl font-normal text-heading">连接你的 Linux 电脑</h1>
      {installer.error && (
        <p role="alert" className="text-sm text-destructive">
          {installer.error.message}
        </p>
      )}
      <div className="space-y-2">
        <button
          type="button"
          className="flex w-full items-center justify-between rounded-2xl bg-white/60 p-4 text-left shadow-soft"
          onClick={() => install("primary")}
        >
          <span>
            <span className="block text-base text-heading">给我一台专属电脑</span>
            <span className="text-xs text-muted-foreground">默认自主执行</span>
          </span>
          <ChevronRight />
        </button>
        <button
          type="button"
          className="flex w-full items-center justify-between rounded-2xl bg-white/60 p-4 text-left shadow-soft"
          onClick={() => install("server")}
        >
          <span>
            <span className="block text-base text-heading">让我管理你的服务器</span>
            <span className="text-xs text-muted-foreground">高危操作需确认</span>
          </span>
          <ChevronRight />
        </button>
      </div>
      {nodes.data?.items.length ? (
        <p className="text-sm text-muted-foreground">已有 {nodes.data.items.length} 台设备</p>
      ) : null}
      {targetRole && (
        <MachineInstallationDialog
          title={targetRole === "primary" ? "添加专属电脑" : "添加服务器"}
          installation={installer.installation}
          error={installer.error}
          nodes={nodes.data?.items ?? []}
          onRetry={installer.retry}
          onClose={installer.close}
        />
      )}
    </div>
  );
}

function ProfileStep({
  draft,
  setDraft,
  onImport,
  conflict,
  review,
}: {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
  onImport: () => void;
  conflict: boolean;
  review: boolean;
}) {
  const file = useQuery({
    queryKey: ["welcome-profile"],
    queryFn: () => api.memoryFile("PROFILE.md"),
    retry: false,
  });
  useEffect(() => {
    if (!file.data || draft.profileText || draft.profileMode === "preserve") return;
    setDraft((current) => {
      if (file.data!.updated_by !== "system") {
        return {
          ...current,
          profileVersion: file.data!.version,
          profileMode: "preserve" as const,
          profileText: file.data!.content_md,
        };
      }
      const p = parseProfileMarkdown(file.data!.content_md);
      return {
        ...current,
        profileVersion: file.data!.version,
        ...(current.bio.trim() ? {} : { bio: p.introduction }),
        ...(current.interests.length > 0 ? {} : { interests: p.interests }),
      };
    });
  }, [file.data, draft.profileMode, draft.profileText, setDraft]);
  const generated = draft.profileText || makeProfile(draft);
  return (
    <div className="space-y-5">
      <AvatarMark avatar={draft.avatar} avatarUrl={draft.avatarUrl} size="small" />
      <h1 className="text-3xl font-normal text-heading">
        {draft.ownerName.trim()
          ? `${draft.ownerName.trim()}，这是我刚认识的你。`
          : "这是我刚认识的你。"}
      </h1>
      <div className="rounded-2xl bg-white/60 p-5 shadow-soft">
        <h2 className="text-lg font-medium text-heading">我对你的了解</h2>
        {conflict && (
          <p role="alert" className="mt-3 text-sm text-warning">
            画像已被修改，请重新核对或保留现有画像。
          </p>
        )}
        <Textarea
          aria-label="初步了解"
          className="mt-3 min-h-44 border-0 bg-transparent p-0 shadow-none focus-visible:ring-0"
          value={generated}
          readOnly={review}
          onChange={(event) =>
            setDraft((current) => ({
              ...current,
              profileText: event.target.value,
              profileMode: "initialize",
            }))
          }
        />
        <div className="mt-3 flex flex-wrap gap-2">
          {review && (
            <a
              className="inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium text-brand hover:bg-brand-soft"
              href="/memories?path=PROFILE.md"
            >
              在记忆中编辑
            </a>
          )}
          {!review && (
            <>
              <Button
                variant="link"
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    profileText: makeProfile(current),
                    profileMode: "initialize",
                  }))
                }
              >
                恢复预览
              </Button>
              <Button variant="ghost" onClick={onImport}>
                导入记忆
              </Button>
              {file.data && (
                <Button
                  variant="ghost"
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      profileMode: "preserve",
                      profileText: file.data!.content_md,
                      profileVersion: file.data!.version,
                    }))
                  }
                >
                  保留现有画像
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function WelcomePage() {
  const [params] = useSearchParams();
  const review = params.get("mode") === "review";
  const bootstrap = useBootstrap();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [steps, setSteps] = useState([0]);
  const screen = steps.at(-1)!;
  const go = (step: number) => setSteps([...steps, step]);
  const checkModel = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery({
        queryKey: settingsKeys.model,
        queryFn: api.modelConfig,
        staleTime: 0,
        retry: false,
      }),
    onSettled: (config) =>
      go(
        config?.availability === "ready" && config.provider !== "mock" && config.configured ? 5 : 4,
      ),
  });
  const [avatarGroup, setAvatarGroup] = useState(0);
  const [showImport, setShowImport] = useState(false);
  const [skipPrompt, setSkipPrompt] = useState(false);
  const [customTopic, setCustomTopic] = useState("");
  const [profileConflict, setProfileConflict] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<Draft>({
    ownerName: "",
    botName: DEFAULT_BOT_NAME,
    avatar: { kind: "preset", id: "0" },
    avatarUrl: null,
    interests: [],
    bio: "",
    profileText: "",
    profileVersion: 1,
    profileMode: "initialize",
    modelConnected: false,
  });
  useEffect(() => {
    if (!bootstrap.data) return;
    setDraft((current) => ({
      ...current,
      ownerName: current.ownerName || bootstrap.data.owner.display_name,
      botName:
        current.botName === DEFAULT_BOT_NAME
          ? bootstrap.data.bot.name.trim() || DEFAULT_BOT_NAME
          : current.botName,
      avatar:
        current.avatar.kind === "preset" &&
        current.avatar.id === "0" &&
        bootstrap.data.bot.avatar_url
          ? { kind: "upload", id: bootstrap.data.bot.avatar_url }
          : current.avatar,
      avatarUrl: current.avatarUrl ?? bootstrap.data.bot.avatar_url,
      interests: current.interests,
    }));
  }, [bootstrap.data]);
  useEffect(() => {
    if (bootstrap.data && !bootstrap.data.needs_onboarding && !review)
      navigate("/chat", { replace: true });
  }, [bootstrap.data, navigate, review]);
  const complete = useMutation({
    mutationFn: async () => {
      const input: OnboardingCompleteRequest = {
        action: "complete",
        user_display_name: draft.ownerName.trim(),
        bot_name: draft.botName.trim() || DEFAULT_BOT_NAME,
        avatar: draft.avatar,
        profile:
          draft.profileMode === "preserve"
            ? { mode: "preserve" }
            : {
                mode: "initialize",
                expected_version: draft.profileVersion,
                content_md: draft.profileText || makeProfile(draft),
              },
      };
      if (review) {
        await api.updateGeneralSettings({
          owner_display_name: input.user_display_name,
          bot_name: input.bot_name,
          ...(draft.avatarUrl ? { avatar_url: draft.avatarUrl } : {}),
        });
        return api.bootstrap();
      }
      return api.completeOnboarding(input);
    },
    onSuccess: async (result) => {
      setProfileConflict(false);
      queryClient.setQueryData(["bootstrap"], result);
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      navigate("/chat", { replace: true });
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === "VERSION_CONFLICT") {
        setProfileConflict(true);
        setSteps((visited) => visited.slice(0, -1));
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });
  const skip = useMutation({
    mutationFn: () => api.completeOnboarding({ action: "skip" }),
    onSuccess: (result) => {
      setSkipPrompt(false);
      queryClient.setQueryData(["bootstrap"], result);
      navigate("/chat", { replace: true });
    },
    onError: (error) => {
      setSkipPrompt(false);
      toast(error instanceof Error ? error.message : "暂时无法跳过", "error");
    },
  });
  const canNext = screen !== 0 || draft.ownerName.trim().length > 0;
  const selectAvatar = async (file?: File) => {
    if (!file) return;
    setUploading(true);
    try {
      const uploaded = await api.uploadAvatar(file);
      const uploadedId = uploaded.id ?? uploaded.avatar?.id;
      if (!uploadedId) throw new Error("头像上传未返回引用");
      const uploadedUrl = uploaded.url ?? uploaded.avatar?.url;
      setDraft((current) => ({
        ...current,
        avatar: { kind: "upload", id: uploadedId },
        avatarUrl: uploadedUrl ?? URL.createObjectURL(file),
      }));
    } catch (error) {
      toast(error instanceof Error ? error.message : "头像上传失败", "error");
    } finally {
      setUploading(false);
    }
  };
  const folders = useQuery({
    queryKey: ["welcome-memory-tree"],
    queryFn: api.memoryTree,
    enabled: showImport,
    retry: false,
  });
  const busy = complete.isPending || skip.isPending || checkModel.isPending || uploading;
  const back = () => {
    if (!busy && steps.length > 1) setSteps(steps.slice(0, -1));
  };
  useShortcut(screen > 0 && !skipPrompt && !showImport ? "escape" : null, back, {
    allowInInput: true,
    description: "返回上一步",
  });
  if (bootstrap.isPending)
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <Sun className="animate-pulse text-warm" />
      </div>
    );
  if (bootstrap.isError) {
    if (authErrorStatus(bootstrap.error) === 401) return <Navigate to="/login" replace />;
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <Button variant="secondary" onClick={() => void bootstrap.refetch()}>
          重试
        </Button>
      </div>
    );
  }
  if (!bootstrap.data) return null;
  const current = screen;
  const next = () => {
    if (busy || !canNext) return;
    if (current === 3) checkModel.mutate();
    else if (current < 7) go(current + 1);
    else complete.mutate();
  };
  const screenContent = [
    <div key="owner" className="space-y-8">
      <Sun className="size-24 text-white/80" strokeWidth={1.5} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        嗨，初次见面。
        <br />
        我怎么称呼你？
      </h1>
      <Input
        aria-label="你的称呼"
        autoFocus
        maxLength={40}
        className="h-auto rounded-none border-0 border-b border-foreground/25 bg-transparent px-0 py-3 text-right text-3xl shadow-none focus-visible:border-brand focus-visible:ring-0"
        placeholder="你的名字"
        value={draft.ownerName}
        onValueChange={(value) => setDraft((current) => ({ ...current, ownerName: value }))}
      />
    </div>,
    <div key="bot" className="space-y-8">
      <Sun className="size-24 text-white/80" strokeWidth={1.5} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        {draft.ownerName.trim() || "你"}，很高兴认识你。
        <br />
        你想怎么叫我？
      </h1>
      <Input
        aria-label="助手名字"
        maxLength={40}
        className="h-auto rounded-none border-0 border-b border-foreground/25 bg-transparent px-0 py-3 text-right text-3xl shadow-none focus-visible:border-brand focus-visible:ring-0"
        value={draft.botName}
        onValueChange={(value) => setDraft((current) => ({ ...current, botName: value }))}
      />
      <Button
        variant="ghost"
        onClick={() =>
          setDraft((value) => ({
            ...value,
            botName:
              ["阿澜", "知夏", "松子", "小满", "闻溪", "青禾", "星野", DEFAULT_BOT_NAME][
                Math.floor(Math.random() * 8)
              ] ?? DEFAULT_BOT_NAME,
          }))
        }
      >
        换一个名字
      </Button>
    </div>,
    <div key="avatar" className="space-y-6">
      <h1 className="text-3xl font-normal text-heading">
        给{draft.botName || DEFAULT_BOT_NAME}挑个头像吧。
      </h1>
      <div className="grid grid-cols-3 gap-4">
        {AVATARS.slice(avatarGroup * 6, avatarGroup * 6 + 6).map((label, index) => {
          const id = avatarGroup * 6 + index;
          return (
            <button
              type="button"
              key={label}
              aria-label={label}
              aria-pressed={draft.avatar.kind === "preset" && avatarId(draft.avatar) === String(id)}
              className="mx-auto rounded-full p-1 transition data-[pressed=true]:ring-2 data-[pressed=true]:ring-brand"
              data-pressed={draft.avatar.kind === "preset" && avatarId(draft.avatar) === String(id)}
              onClick={() =>
                setDraft((value) => ({
                  ...value,
                  avatar: { kind: "preset", id: String(id) },
                  avatarUrl: null,
                }))
              }
            >
              <AvatarMark avatar={{ kind: "preset", id: String(id) }} />
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="ghost" onClick={() => setAvatarGroup((value) => (value + 1) % 2)}>
          换一组
        </Button>
        <Button
          variant="ghost"
          onClick={() =>
            setDraft((value) => ({
              ...value,
              avatar: { kind: "preset", id: String(Math.floor(Math.random() * AVATARS.length)) },
              avatarUrl: null,
            }))
          }
        >
          <Shuffle />
          随机选择
        </Button>
        <Button variant="ghost" disabled={uploading} onClick={() => fileInput.current?.click()}>
          <ImagePlus />
          自选图片
        </Button>
        <input
          ref={fileInput}
          hidden
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={(event) => void selectAvatar(event.target.files?.[0])}
        />
      </div>
      <div className="flex justify-center">
        <AvatarMark avatar={draft.avatar} avatarUrl={draft.avatarUrl} />
      </div>
    </div>,
    <div key="interest" className="space-y-6">
      <h1 className="text-3xl leading-tight font-normal text-heading">
        最近什么事，
        <br />
        让你一聊就停不下来？
      </h1>
      <div className="flex flex-wrap gap-2">
        {TOPICS.map((topic) => {
          const selected = draft.interests.includes(topic);
          return (
            <button
              type="button"
              key={topic}
              aria-pressed={selected}
              className={`rounded-full px-3 py-2 text-sm transition ${selected ? "bg-primary text-primary-foreground" : "bg-white/60 text-foreground hover:bg-white"}`}
              onClick={() =>
                setDraft((value) => ({
                  ...value,
                  interests: selected
                    ? value.interests.filter((item) => item !== topic)
                    : value.interests.length < 8
                      ? [...value.interests, topic]
                      : value.interests,
                }))
              }
            >
              {topic}
            </button>
          );
        })}
      </div>
      <Textarea
        aria-label="自我介绍"
        rows={3}
        maxLength={320}
        value={draft.bio}
        onChange={(event) => setDraft((value) => ({ ...value, bio: event.target.value }))}
        placeholder={`写给${draft.botName || DEFAULT_BOT_NAME}的一句话`}
      />
      <div className="flex gap-2">
        <Input
          aria-label="一个话题"
          value={customTopic}
          maxLength={40}
          placeholder="自己添加"
          onValueChange={setCustomTopic}
        />
        <Button
          variant="secondary"
          disabled={!customTopic.trim() || draft.interests.length >= 8}
          onClick={() => {
            const topic = profileText(customTopic);
            if (!topic || draft.interests.includes(topic)) return;
            setDraft((value) => ({ ...value, interests: [...value.interests, topic].slice(0, 8) }));
            setCustomTopic("");
          }}
        >
          添加
        </Button>
      </div>
      <Button variant="ghost" onClick={() => setShowImport(true)}>
        导入记忆
      </Button>
    </div>,
    <ModelStep key="model" onConnected={next} onContinue={next} />,
    <MachineStep
      key="machine"
      onSelected={(role) => setDraft((value) => ({ ...value, machineRole: role }))}
    />,
    <ProfileStep
      key="profile"
      draft={draft}
      setDraft={setDraft}
      onImport={() => setShowImport(true)}
      conflict={profileConflict}
      review={review}
    />,
    <div key="start" className="space-y-8">
      <AvatarMark avatar={draft.avatar} avatarUrl={draft.avatarUrl} />
      <h1 className="text-4xl leading-tight font-normal text-heading">
        {draft.ownerName.trim() ? `${draft.ownerName.trim()}，` : ""}我们从今天开始吧。
      </h1>
    </div>,
  ][current]!;
  const nextLabel =
    current === 7
      ? review
        ? "保存"
        : "开始"
      : current === 3 && !draft.interests.length && !draft.bio.trim()
        ? "跳过这一步"
        : current === 4
          ? "稍后设置"
          : current === 5
            ? "以后再说"
            : "继续";
  return (
    <main className="min-h-dvh text-foreground">
      <WelcomeHeader
        screen={current}
        onBack={back}
        onSkip={() => (review ? navigate("/chat", { replace: true }) : setSkipPrompt(true))}
        disabled={complete.isPending || skip.isPending}
        skipLabel={review ? "返回" : "跳过初见"}
      />
      <div className="mx-auto flex min-h-[calc(100dvh-132px)] w-full max-w-[620px] flex-col justify-center px-6 py-8 sm:px-10">
        <div className="animate-fade">{screenContent}</div>
      </div>
      <footer className="safe-bottom mx-auto flex w-full max-w-[620px] gap-2 px-6 pb-6 sm:px-10">
        <Button
          aria-label={nextLabel}
          className="h-14 w-full text-base"
          variant="brand"
          disabled={!canNext || complete.isPending || skip.isPending}
          onClick={next}
        >
          {nextLabel}
          <ChevronRight />
        </Button>
      </footer>
      {showImport && (
        <MemoryImportDialog
          folders={folders.data?.folders ?? []}
          onClose={() => setShowImport(false)}
          onImported={() => setShowImport(false)}
        />
      )}
      <ConfirmDialog
        open={skipPrompt}
        title="跳过初见？"
        description="之后可以从设置重新进入。"
        confirmLabel="跳过"
        pending={skip.isPending}
        onClose={() => setSkipPrompt(false)}
        onConfirm={() => skip.mutate()}
      />
    </main>
  );
}
