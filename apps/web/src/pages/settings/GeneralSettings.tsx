import type { Bootstrap, NotificationPreferences, PushConfig } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { useState } from "react";
import { MemoryConflict, MemoryHistory } from "@/components/MemoryDialogs";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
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

function Profile({ bootstrap }: { bootstrap: Bootstrap }) {
  const { owner, bot } = bootstrap;
  const client = useQueryClient();
  const { toast } = useToast();
  const [display, setDisplay] = useState<string>();
  const [name, setName] = useState<string>();
  const [quiet, setQuiet] = useState<boolean>();
  const displayName = (display ?? owner.display_name).trim();
  const assistant = (name ?? bot.name).trim();
  const changeDisplay = displayName !== owner.display_name;
  const changeName = assistant !== bot.name;
  const changeQuiet = quiet !== undefined && quiet !== bot.quiet_mode;
  const dirty = changeDisplay || changeName || changeQuiet;
  const save = useMutation({
    mutationFn: () =>
      api.updateGeneralSettings({
        ...(changeDisplay ? { owner_display_name: displayName } : {}),
        ...(changeName ? { bot_name: assistant } : {}),
        ...(changeQuiet ? { quiet_mode: quiet } : {}),
      }),
    onSuccess: () => {
      setDisplay(undefined);
      setName(undefined);
      setQuiet(undefined);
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
      <SwitchRow
        label="默认保持安静"
        checked={quiet ?? bot.quiet_mode}
        disabled={save.isPending}
        onChange={setQuiet}
      />
      <div className="flex justify-end px-4 py-3">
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
