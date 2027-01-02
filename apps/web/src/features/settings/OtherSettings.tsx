import { settingsApi } from "@/features/settings/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HealthState } from "@shiguang/shared";
import { useShortcutHint } from "@ui-sdk/react/shortcuts";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Status } from "@/components/ui/status";

import { formatDateTime } from "@/lib/utils";
import { settingsKeys } from "./sections";
import { Card, LoadingRows, Retry, SectionTitle } from "./SettingsUi";

const healthMeta: Record<HealthState, { label: string; tone: "success" | "error" | "muted" }> = {
  ok: { label: "正常", tone: "success" },
  degraded: { label: "异常", tone: "error" },
  unknown: { label: "未知", tone: "muted" },
};

function StatusRow({
  label,
  state,
  detail,
}: {
  label: string;
  state: HealthState;
  detail?: string | null;
}) {
  const { label: text, tone } = healthMeta[state];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[14px]">
      <span className="text-heading">{label}</span>
      <span className="flex min-w-0 items-center gap-2.5">
        {detail ? (
          <span className="truncate font-mono text-[12px] text-muted-foreground tabular-nums">
            {detail}
          </span>
        ) : null}
        <Status tone={tone}>{text}</Status>
      </span>
    </div>
  );
}

function SystemStatusCard() {
  const query = useQuery({
    queryKey: settingsKeys.systemStatus,
    queryFn: settingsApi.systemStatus,
  });
  const status = query.data;

  return (
    <div id="system-status" tabIndex={-1}>
      <SectionTitle title="系统状态">
        <Button
          variant="ghost"
          size="sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          刷新
        </Button>
      </SectionTitle>
      <Card>
        {!status ? (
          query.isPending ? (
            <LoadingRows />
          ) : (
            <Retry onRetry={() => void query.refetch()} />
          )
        ) : (
          <>
            <div className="flex items-center justify-between gap-4 px-4 py-3 text-[14px]">
              <span className="text-heading">版本</span>
              <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
                {status.version}
              </span>
            </div>
            <StatusRow
              label="最近验证备份"
              state={status.backup.status}
              detail={status.backup.verified_at ? formatDateTime(status.backup.verified_at) : null}
            />
            <StatusRow
              label="模型"
              state={status.model.status}
              detail={status.model.verified_at ? formatDateTime(status.model.verified_at) : null}
            />
            <StatusRow label="调度" state={status.scheduler.status} />
            <StatusRow
              label="设备"
              state={status.machine.status}
              detail={
                status.machine.total_count > 0
                  ? `${status.machine.online_count}/${status.machine.total_count}`
                  : null
              }
            />
            <StatusRow label="数据库" state={status.storage.sqlite} />
            <StatusRow label="对象存储" state={status.storage.r2} />
            <div className="flex items-center justify-between gap-4 px-4 py-3 text-[14px]">
              <span className="text-heading">检查时间</span>
              <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
                {formatDateTime(status.checked_at)}
              </span>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}

const outcomes = {
  healthy: "服务正常",
  recovered: "已恢复",
  automatic: "自动恢复等待中",
  cooldown: "冷却中，稍后再试",
  daily_limit: "已达日上限",
  failed: "仍无法连接",
};

function ServiceStatusCard() {
  const client = useQueryClient();
  const { toast } = useToast();
  const query = useQuery({ queryKey: settingsKeys.usage, queryFn: settingsApi.settingsUsage });
  const usage = query.data;

  const probe = useMutation({
    mutationFn: settingsApi.probeModel,
    onSuccess: ({ status }) => toast(outcomes[status], status === "failed" ? "error" : "default"),
    onError: () => toast("连接异常", "error"),
    onSettled: () => client.invalidateQueries({ queryKey: settingsKeys.usage }),
  });

  const failed = probe.isError || probe.data?.status === "failed";

  return (
    <div id="inspector" tabIndex={-1}>
      <SectionTitle title="服务状态" />
      <Card>
        {!usage ? (
          query.isPending ? (
            <LoadingRows />
          ) : (
            <Retry onRetry={() => void query.refetch()} />
          )
        ) : (
          <div className="flex flex-wrap items-center gap-3 px-4 py-3.5 text-[14px] text-heading">
            <span>模型服务</span>
            {usage.budget_exhausted ? (
              <Status tone="error">已达日上限</Status>
            ) : failed ? (
              <Status tone="error">连接异常</Status>
            ) : usage.circuit_open ? (
              <Status tone="warning">熔断冷却中</Status>
            ) : (
              <Status tone="success">正常</Status>
            )}
            <Button
              className="ml-auto"
              variant={usage.circuit_open || failed ? "secondary" : "ghost"}
              size="sm"
              disabled={probe.isPending}
              onClick={() => probe.mutate()}
            >
              探测恢复
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}

function ShortcutsList() {
  const sendHint = useShortcutHint("mod+enter");
  const saveHint = useShortcutHint("mod+s");
  const items = [
    { label: "发送消息 / 提交编辑", keys: sendHint.text, aria: sendHint.ariaKeyshortcuts },
    { label: "保存记忆、SOUL 或日记", keys: saveHint.text, aria: saveHint.ariaKeyshortcuts },
    { label: "拾光范围多选", keys: "Shift + 点击" },
    { label: "退出编辑 / 关闭搜索 / 返回", keys: "Esc" },
  ];

  return (
    <div id="shortcuts" tabIndex={-1}>
      <SectionTitle title="快捷键" />
      <Card>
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
      </Card>
    </div>
  );
}

function AboutCard() {
  return (
    <div id="about" tabIndex={-1}>
      <SectionTitle title="关于" />
      <Card>
        <div className="flex items-center justify-between gap-4 px-4 py-3.5 text-[14px]">
          <span className="text-heading">版本</span>
          <span className="font-mono text-[13px] text-muted-foreground tabular-nums">v0.1.0</span>
        </div>
        <div className="flex items-center justify-between gap-4 px-4 py-3.5 text-[14px]">
          <span className="text-heading">部署方式</span>
          <span className="text-[13px] text-muted-foreground">单人自部署</span>
        </div>
      </Card>
    </div>
  );
}

export function OtherSettings() {
  return (
    <>
      <SystemStatusCard />
      <ServiceStatusCard />
      <ShortcutsList />
      <AboutCard />
    </>
  );
}
