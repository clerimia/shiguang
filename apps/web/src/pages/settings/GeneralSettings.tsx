import type { AvatarRef, Bootstrap, NotificationPreferences, PushConfig } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { BotAvatar, BotAvatarPicker } from "@/components/BotAvatar";
import { MemoryConflict, MemoryHistory } from "@/components/MemoryDialogs";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiRequestError } from "@/lib/api";
import {
  currentPushSubscription,
  notificationStatus,
  requestNotificationPermission,
  subscribePush,
  unsubscribePush,
} from "@/lib/notifications";
import { timeAgo } from "@/lib/utils";
import { FONT_SCALE_OPTIONS, usePreferences } from "./preferences";
import { settingsKeys } from "./sections";
import { Card, LoadingRows, Retry, SectionTitle, Status, SwitchRow } from "./SettingsUi";

const categories = { approval: "需要审批", briefing: "每日简报", proactive: "主动提醒" };
type Category = keyof typeof categories;

function Notifications() {
  const { toast } = useToast();
  const client = useQueryClient();
  const queryKey = ["push"] as const;
  const config = useQuery({ queryKey, queryFn: api.pushConfig });
  const prefs = config.data?.preferences;
  const { permission, needsHomeScreen } = notificationStatus();
  const subscriptionKey = ["push-subscription"] as const;
  const local = useQuery({
    queryKey: subscriptionKey,
    queryFn: async () => !!config.data?.subscription_count && !!(await currentPushSubscription()),
    staleTime: 30_000,
    enabled: !!config.data?.vapid_configured && !!prefs?.enabled,
  });
  const [denied, setDenied] = useState(false);
  const blocked = permission === "denied" || (denied && permission !== "granted");
  const unavailable = blocked || permission === "unsupported";
  const enabled = !!prefs?.enabled && permission === "granted";
  const change = useMutation({
    mutationFn: async ({ checked, category }: { checked: boolean; category?: Category }) => {
      const current = config.data!;
      const previous = current.preferences;
      let next: NotificationPreferences;
      let offline = false;
      if (category) {
        next = { ...previous, categories: { ...previous.categories, [category]: checked } };
      } else {
        if (checked) {
          const granted = await requestNotificationPermission();
          setDenied(granted === "denied");
          if (granted !== "granted") return;
          if (current.vapid_configured) offline = await subscribePush(current);
        } else if (!(await unsubscribePush())) throw new Error("取消订阅失败");
        next = { ...previous, enabled: checked };
      }
      try {
        const result = await api.updateNotificationPreferences(next);
        if (!category) client.setQueryData(subscriptionKey, offline);
        return result;
      } catch (error) {
        if (offline && !previous.enabled) await unsubscribePush();
        if (!category && !checked && previous.enabled) await subscribePush(current);
        throw error;
      }
    },
    onSuccess: (result) => {
      if (result)
        client.setQueryData(queryKey, (old: PushConfig) => ({
          ...old,
          preferences: result.preferences,
        }));
    },
    onError: () => toast("通知设置保存失败", "error"),
    onSettled: (result, error, variables) => {
      if (!variables.category && config.data?.vapid_configured && !error && result)
        return client.invalidateQueries({ queryKey });
    },
  });
  function status() {
    if (change.isPending && !change.variables?.category)
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Spinner className="size-3" />
          授权中…
        </span>
      );
    if (needsHomeScreen) return <Status tone="warning">需添加到主屏幕</Status>;
    if (blocked) return <Status tone="warning">浏览器已阻止</Status>;
    if (unavailable) return <Status>当前浏览器不支持</Status>;
    if (!prefs) return null;
    if (!enabled) return <Status>已关闭</Status>;
    if (!config.data?.vapid_configured) return <Status tone="info">仅前台提醒</Status>;
    return local.data ? (
      <Status tone="success">已开启 · 离线可用</Status>
    ) : (
      <Status tone="warning">仅前台提醒</Status>
    );
  }
  return (
    <div>
      <SectionTitle title="通知">{status()}</SectionTitle>
      <Card>
        {config.isError ? (
          <div className="flex items-center gap-3 px-4 py-3">
            <Status tone="error">加载失败</Status>
            <Button variant="secondary" size="sm" onClick={() => void config.refetch()}>
              重试
            </Button>
          </div>
        ) : (
          <>
            <SwitchRow
              label="允许通知"
              checked={enabled}
              disabled={unavailable || !prefs || change.isPending}
              onChange={(checked) => change.mutate({ checked })}
            />
            {prefs &&
              enabled &&
              !unavailable &&
              (Object.keys(categories) as Category[]).map((category) => (
                <SwitchRow
                  key={category}
                  label={categories[category]}
                  checked={prefs.categories[category]}
                  disabled={change.isPending}
                  onChange={(checked) => change.mutate({ category, checked })}
                />
              ))}
          </>
        )}
      </Card>
    </div>
  );
}

const sameAvatar = (a?: AvatarRef | null, b?: AvatarRef | null): boolean =>
  a?.kind === b?.kind && a?.id === b?.id;

function Profile({ bootstrap }: { bootstrap: Bootstrap }) {
  const { owner, bot } = bootstrap;
  const client = useQueryClient();
  const { toast } = useToast();
  const [display, setDisplay] = useState<string>();
  const [name, setName] = useState<string>();
  const [avatarDraft, setAvatarDraft] = useState<{
    avatar: AvatarRef;
    avatarUrl: string | null;
  } | null>(null);
  const displayName = (display ?? owner.display_name).trim();
  const assistant = (name ?? bot.name).trim();
  const currentAvatar = bot.avatar ?? ({ kind: "preset", id: "sky-1" } as const);
  const activeAvatar = avatarDraft?.avatar ?? currentAvatar;
  const activeAvatarUrl = avatarDraft ? avatarDraft.avatarUrl : bot.avatar_url;
  const changeDisplay = displayName !== owner.display_name;
  const changeName = assistant !== bot.name;
  const changeAvatar = avatarDraft !== null && !sameAvatar(avatarDraft.avatar, bot.avatar);
  const dirty = changeDisplay || changeName || changeAvatar;
  const save = useMutation({
    mutationFn: () =>
      api.updateGeneralSettings({
        ...(changeDisplay ? { owner_display_name: displayName } : {}),
        ...(changeName ? { bot_name: assistant } : {}),
        ...(changeAvatar ? { avatar: avatarDraft.avatar } : {}),
      }),
    onSuccess: () => {
      setDisplay(undefined);
      setName(undefined);
      setAvatarDraft(null);
      toast("已保存", "success");
    },
    onError: () => toast("资料保存失败", "error"),
    onSettled: () => client.invalidateQueries({ queryKey: ["bootstrap"] }),
  });
  const inputClass =
    "max-w-[60%] border-0 bg-transparent text-right shadow-none focus-visible:bg-white";
  return (
    <fieldset disabled={save.isPending} className="min-w-0 divide-y divide-border">
      <label className="flex items-center justify-between px-4 py-2 text-[14px] text-heading">
        我的称呼
        <Input
          aria-label="我的称呼"
          maxLength={40}
          className={inputClass}
          value={display ?? owner.display_name}
          onChange={(e) => setDisplay(e.target.value)}
        />
      </label>
      <label className="flex items-center justify-between px-4 py-2 text-[14px] text-heading">
        助手名称
        <Input
          aria-label="助手名称"
          maxLength={40}
          placeholder="拾光"
          className={inputClass}
          value={name ?? bot.name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="space-y-3 px-4 py-3">
        <div className="flex items-center justify-between gap-3 text-[14px] text-heading">
          <span>助手头像</span>
          <BotAvatar
            avatar={activeAvatar}
            avatarUrl={activeAvatarUrl}
            name={assistant || "拾光"}
            size={40}
          />
        </div>
        <BotAvatarPicker
          layout="compact"
          value={activeAvatar}
          previewUrl={activeAvatarUrl}
          disabled={save.isPending}
          onChange={(avatar, avatarUrl) => setAvatarDraft({ avatar, avatarUrl })}
        />
      </div>
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <Link
          to="/welcome?mode=review"
          className="inline-flex items-center gap-1 text-[14px] text-accent-foreground hover:underline"
        >
          重新进入初见
          <ChevronRight size={14} aria-hidden="true" />
        </Link>
        <Button
          variant="brand"
          size="sm"
          disabled={!dirty || !assistant || !displayName || save.isPending}
          onClick={() => save.mutate()}
        >
          保存
        </Button>
      </div>
    </fieldset>
  );
}

function SoulCard() {
  const { toast } = useToast();
  const client = useQueryClient();
  const query = useQuery({ queryKey: settingsKeys.soul, queryFn: api.soul });
  const file = query.data;
  const [draft, setDraft] = useState<{ content: string; version: number }>();
  const [conflict, setConflict] = useState(false);

  const save = useMutation({
    mutationFn: () => api.saveSoul(draft!.content, draft!.version),
    onSuccess: ({ file: updated }) => {
      client.setQueryData(settingsKeys.soul, updated);
      setDraft(undefined);
      void client.invalidateQueries({ queryKey: ["memories"] });
      toast("已保存", "success");
    },
    onError: async (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        await query.refetch();
        setConflict(true);
        return;
      }
      toast("保存失败", "error");
    },
  });

  const canSave =
    Boolean(file && draft && draft.content !== file.content_md) && !save.isPending && !conflict;

  useShortcut("mod+s", () => save.mutate(), {
    allowInInput: true,
    when: () => canSave && !document.querySelector('[role="dialog"]'),
    description: "保存 SOUL.md",
  });

  return (
    <div id="soul" tabIndex={-1}>
      <div id="instructions" tabIndex={-1}>
        <SectionTitle title="SOUL.md">
          {file && (
            <span className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
              v{file.version} · {timeAgo(file.updated_at)}
            </span>
          )}
        </SectionTitle>
        <Card>
          {!file ? (
            query.isPending ? (
              <LoadingRows />
            ) : (
              <Retry onRetry={() => void query.refetch()} />
            )
          ) : (
            <>
              <div className="p-3">
                <Textarea
                  readOnly={save.isPending}
                  aria-label="SOUL.md"
                  placeholder="写下希望拾光保持的语气、风格与偏好"
                  spellCheck={false}
                  className="max-h-[420px] min-h-[220px] resize-y border-0 bg-transparent px-1 py-1 font-mono text-[13px] leading-6 shadow-none focus-visible:ring-0"
                  value={draft?.content ?? file.content_md}
                  onChange={(e) =>
                    setDraft({ version: draft?.version ?? file.version, content: e.target.value })
                  }
                />
              </div>
              <div className="flex items-center justify-end gap-2 px-4 py-3">
                <MemoryHistory file={file} />
                <Button
                  variant="brand"
                  size="sm"
                  aria-label="保存 SOUL.md"
                  disabled={!canSave}
                  onClick={() => save.mutate()}
                >
                  {save.isPending && <Spinner />}保存
                </Button>
              </div>
              <MemoryConflict
                open={conflict}
                onClose={() => setConflict(false)}
                onReload={() => setDraft(undefined)}
              />
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

function MomentCaptureCard() {
  const { toast } = useToast();
  const client = useQueryClient();
  const queryKey = ["settings", "moment-capture"] as const;
  const query = useQuery({ queryKey, queryFn: api.momentCaptureSettings });
  const [plaintextToken, setPlaintextToken] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);

  const rotate = useMutation({
    mutationFn: () => api.rotateMomentCaptureToken(),
    onSuccess: (res) => {
      setPlaintextToken(res.token);
      client.setQueryData(queryKey, res.settings);
      toast("密钥已更新，请及时复制", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "操作失败", "error"),
  });

  const disable = useMutation({
    mutationFn: () => api.disableMomentCapture(),
    onSuccess: (settings) => {
      setConfirmDisable(false);
      setPlaintextToken(null);
      client.setQueryData(queryKey, settings);
      toast("已停用", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "停用失败", "error"),
  });

  const origin = typeof window !== "undefined" ? window.location.origin : "https://your-host";
  const endpoint = `${origin}${query.data?.endpoint_path ?? "/api/moments/capture"}`;
  const curlSnippet = `# JSON 文字 / 链接
curl -X POST "${endpoint}" \\
  -H "Authorization: Bearer ${plaintextToken ?? "<TOKEN>"}" \\
  -H "Content-Type: application/json" \\
  -d '{"content":"想法 #灵感","tags":["灵感"]}'

# multipart/form-data 图片 / 语音 / PDF
curl -X POST "${endpoint}" \\
  -H "Authorization: Bearer ${plaintextToken ?? "<TOKEN>"}" \\
  -F "content=票据存档" \\
  -F "tags=出行" \\
  -F "file=@photo.jpg"`;

  const copyText = async (value: string, message: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast(message, "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <div id="moment-capture" tabIndex={-1}>
      <SectionTitle title="拾光外部速记">
        {query.data &&
          (query.data.enabled ? <Status tone="success">已启用</Status> : <Status>未启用</Status>)}
      </SectionTitle>
      <Card>
        {query.isPending ? (
          <LoadingRows />
        ) : query.isError ? (
          <Retry onRetry={() => void query.refetch()} />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[14px] text-heading">
              <div className="min-w-0">
                <span className="font-mono text-xs text-muted-foreground">
                  {query.data.enabled && query.data.token_preview
                    ? query.data.token_preview
                    : query.data.endpoint_path}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  variant={query.data.enabled ? "secondary" : "brand"}
                  size="sm"
                  disabled={rotate.isPending}
                  onClick={() => rotate.mutate()}
                >
                  {rotate.isPending ? <Spinner className="size-3.5" /> : null}
                  {query.data.enabled ? "轮换密钥" : "生成密钥"}
                </Button>
                {query.data.enabled && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:bg-danger-soft hover:text-destructive"
                    onClick={() => setConfirmDisable(true)}
                  >
                    停用
                  </Button>
                )}
              </div>
            </div>

            {plaintextToken && (
              <div className="flex items-center justify-between gap-2 px-4 py-3">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-heading">
                  {plaintextToken}
                </code>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void copyText(plaintextToken, "已复制密钥")}
                >
                  <Copy size={12} /> 复制
                </Button>
              </div>
            )}

            <div className="px-4 py-3">
              <Collapsible>
                <CollapsibleTrigger className="w-full justify-between text-xs text-muted-foreground hover:text-heading">
                  <span>curl / 快捷指令</span>
                  <ChevronDown
                    size={14}
                    className="transition-transform group-data-[open]:rotate-180"
                  />
                </CollapsibleTrigger>
                <CollapsiblePanel className="mt-2 space-y-2">
                  <pre className="overflow-x-auto rounded-xl bg-primary px-3 py-2.5 font-mono text-[11px] leading-5 text-primary-foreground">
                    <code>{curlSnippet}</code>
                  </pre>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      iOS 快捷指令：选「表单」传 file / content / tags
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => void copyText(curlSnippet, "已复制命令")}
                    >
                      <Copy size={12} /> 复制命令
                    </Button>
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          </>
        )}
      </Card>

      <ConfirmDialog
        open={confirmDisable}
        onClose={() => setConfirmDisable(false)}
        title="停用拾光外部速记？"
        description="现有密钥将立即失效。"
        confirmLabel="停用"
        pending={disable.isPending}
        onConfirm={() => disable.mutate()}
      />
    </div>
  );
}

export function GeneralSettings({ bootstrap }: { bootstrap: Bootstrap }) {
  const prefs = usePreferences();
  return (
    <>
      <div id="companion" tabIndex={-1}>
        <SectionTitle title="资料" />
        <Card>
          <Profile bootstrap={bootstrap} />
        </Card>
      </div>
      <MomentCaptureCard />
      <SoulCard />
      <Notifications />
      <div>
        <SectionTitle title="外观" />
        <Card>
          <div className="flex items-center justify-between gap-3 px-4 py-3 text-[14px] text-heading">
            字号
            <RadioChipGroup
              aria-label="字号"
              options={FONT_SCALE_OPTIONS}
              value={bootstrap.owner.font_scale}
              onChange={(font_scale) => {
                if (font_scale && !prefs.isPending) prefs.mutate({ font_scale });
              }}
            />
          </div>
        </Card>
      </div>
    </>
  );
}
