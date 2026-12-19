import type { Member, Companion, NotificationPreferences, PushConfig } from "@shiguang/shared";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useShortcutHint } from "@ui-sdk/react/shortcuts";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useBootstrap } from "@/lib/auth";
import { scopedKey, useCare } from "@/lib/care";
import {
  currentPushSubscription,
  notificationStatus,
  requestNotificationPermission,
  subscribePush,
  unsubscribePush,
} from "@/lib/notifications";
import { usePreferences, FONT_SCALE_OPTIONS } from "./preferences";
import { Card, SectionTitle, LoadingRows, Retry, Status, SwitchRow } from "./SettingsUi";

const ShortcutsList = () => {
  const sendHint = useShortcutHint("mod+enter");
  const saveHint = useShortcutHint("mod+s");
  const items = [
    { label: "发送消息 / 提交编辑", keys: sendHint.text, aria: sendHint.ariaKeyshortcuts },
    { label: "保存记忆、准则或日记", keys: saveHint.text, aria: saveHint.ariaKeyshortcuts },
    { label: "回廊范围多选", keys: "Shift + 点击" },
    { label: "退出编辑 / 关闭搜索 / 返回", keys: "Esc" },
  ];

  return (
    <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
      {items.map((item) => (
        <div key={item.label} className="flex items-center justify-between gap-4 px-4 py-3.5">
          <span className="text-[14px] text-heading">{item.label}</span>
          <kbd
            aria-keyshortcuts={item.aria}
            className="rounded-lg bg-muted px-2 py-1 font-mono text-xs text-muted-foreground"
          >
            {item.keys}
          </kbd>
        </div>
      ))}
    </section>
  );
};

const categories = { approval: "需要审批", briefing: "每日简报", proactive: "主动提醒" };
type Category = keyof typeof categories;

function Notifications() {
  const { viewMemberId } = useCare();
  const { toast } = useToast();
  const client = useQueryClient();
  const queryKey = scopedKey("push", viewMemberId);
  const config = useQuery({ queryKey, queryFn: api.pushConfig });
  const prefs = config.data?.preferences;
  const { permission, needsHomeScreen } = notificationStatus();
  const subscriptionKey = scopedKey("push-subscription", viewMemberId);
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
          <Retry onRetry={() => void config.refetch()} />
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

function Profile({ me, companion }: { me: Member; companion: Companion }) {
  const { isCareView, viewScope } = useCare();
  const client = useQueryClient();
  const { toast } = useToast();
  const [display, setDisplay] = useState<string>();
  const [name, setName] = useState<string>();
  const [quiet, setQuiet] = useState<boolean>();
  const displayName = (display ?? me.display_name).trim();
  const assistant = (name ?? companion.name).trim();
  const changeDisplay = !isCareView && displayName !== me.display_name;
  const changeName = assistant !== companion.name;
  const changeQuiet = quiet !== undefined && quiet !== companion.quiet_mode;
  const dirty = changeDisplay || changeName || changeQuiet;
  const save = useMutation({
    mutationFn: async () => {
      if (changeName || changeQuiet)
        await api.updateCompanion({
          ...(changeName ? { name: assistant } : {}),
          ...(changeQuiet ? { quiet_mode: quiet } : {}),
        });
      if (changeDisplay) await api.updateMyPreferences({ display_name: displayName });
    },
    onSuccess: () => toast("已保存", "success"),
    onError: () => toast("资料保存失败", "error"),
    onSettled: async (_, error) => {
      await client.invalidateQueries({ queryKey: ["bootstrap", viewScope] });
      if (!error) {
        setDisplay(undefined);
        setName(undefined);
        setQuiet(undefined);
      }
    },
  });
  const inputClass =
    "max-w-[60%] border-0 bg-transparent text-right shadow-none focus-visible:bg-white";
  return (
    <fieldset disabled={save.isPending} className="min-w-0 divide-y divide-border">
      {!isCareView && (
        <label className="flex items-center justify-between px-4 py-2 text-[14px] text-heading">
          我的称呼
          <Input
            aria-label="我的称呼"
            maxLength={40}
            className={inputClass}
            value={display ?? me.display_name}
            onChange={(e) => setDisplay(e.target.value)}
          />
        </label>
      )}
      <label className="flex items-center justify-between px-4 py-2 text-[14px] text-heading">
        助手名称
        <Input
          aria-label="助手名称"
          maxLength={40}
          placeholder="拾光"
          className={inputClass}
          value={name ?? companion.name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <SwitchRow
        label="默认保持安静"
        checked={quiet ?? companion.quiet_mode}
        disabled={save.isPending}
        onChange={setQuiet}
      />
      <div className="flex justify-end px-4 py-3">
        <Button
          variant="brand"
          size="sm"
          disabled={!dirty || !assistant || (!isCareView && !displayName) || save.isPending}
          onClick={() => save.mutate()}
        >
          保存
        </Button>
      </div>
    </fieldset>
  );
}

export function GeneralSettings({ me }: { me: Member }) {
  const { isCareView, careMember } = useCare();
  const view = useBootstrap();
  const prefs = usePreferences();
  return (
    <>
      <div id="companion" tabIndex={-1}>
        <SectionTitle title={careMember ? "资料 · " + careMember.display_name : "资料"} />
        <Card>
          {view.data ? (
            <Profile me={me} companion={view.data.companion} />
          ) : view.isPending ? (
            <LoadingRows />
          ) : (
            <Retry onRetry={() => void view.refetch()} />
          )}
        </Card>
      </div>
      {!isCareView && (
        <>
          <Notifications />
          <div>
            <SectionTitle title="显示" />
            <Card>
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-[14px] text-heading">
                字号
                <RadioChipGroup
                  aria-label="字号"
                  options={FONT_SCALE_OPTIONS}
                  value={me.font_scale}
                  onChange={(font_scale) => {
                    if (font_scale && !prefs.isPending) prefs.mutate({ font_scale });
                  }}
                />
              </div>
            </Card>
          </div>
        </>
      )}
      {me.ui_density !== "simple" && (
        <div id="shortcuts" tabIndex={-1}>
          <SectionTitle title="快捷键" />
          <ShortcutsList />
        </div>
      )}
    </>
  );
}
