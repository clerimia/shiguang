import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcutHint } from "@ui-sdk/react/shortcuts";
import { Link } from "react-router-dom";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import {
  formatRetryAfter,
  isManualFixModelReason,
  MODEL_AVAILABILITY_META,
  MODEL_REASON_META,
} from "../welcome/model-status";
import { settingsKeys } from "./sections";
import { Card, LoadingRows, Retry, SectionTitle, Status } from "./SettingsUi";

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
  const query = useQuery({ queryKey: settingsKeys.usage, queryFn: api.settingsUsage });
  const modelQuery = useQuery({
    queryKey: settingsKeys.model,
    queryFn: api.modelConfig,
    retry: false,
  });
  const usage = query.data;
  const model = modelQuery.data;

  const probe = useMutation({
    mutationFn: api.probeModel,
    onSuccess: ({ status }) => toast(outcomes[status], status === "failed" ? "error" : "default"),
    onError: () => toast("连接异常", "error"),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: settingsKeys.usage });
      void client.invalidateQueries({ queryKey: settingsKeys.model });
    },
  });

  const failed = probe.isError || probe.data?.status === "failed";
  const needsManualFix =
    model?.availability === "unconfigured" ||
    model?.availability === "unverified" ||
    (model?.availability === "blocked" && isManualFixModelReason(model.reason));
  const retryText = formatRetryAfter(model?.retry_after);

  function statusIndicator() {
    if (model) {
      if (model.availability === "unconfigured") {
        return <Status tone="muted">{MODEL_AVAILABILITY_META.unconfigured.label}</Status>;
      }
      if (model.availability === "unverified") {
        return <Status tone="warning">{MODEL_AVAILABILITY_META.unverified.label}</Status>;
      }
      if (model.availability === "blocked") {
        const reasonLabel = model.reason
          ? MODEL_REASON_META[model.reason].label
          : MODEL_AVAILABILITY_META.blocked.label;
        return (
          <Status tone="error">
            {reasonLabel}
            {retryText ? ` · ${retryText}` : ""}
          </Status>
        );
      }
    }
    if (usage?.budget_exhausted) return <Status tone="error">已达日上限</Status>;
    if (failed) return <Status tone="error">连接异常</Status>;
    if (usage?.circuit_open) return <Status tone="warning">熔断冷却中</Status>;
    if (model?.availability === "ready") return <Status tone="success">已就绪</Status>;
    return <Status tone="muted">状态未知</Status>;
  }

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
            {statusIndicator()}
            {needsManualFix ? (
              <Link
                to="/settings?section=model"
                className="ml-auto text-[13px] font-medium text-accent-foreground hover:underline"
              >
                {model.availability === "unconfigured" ? "去配置" : "去修复"}
              </Link>
            ) : (
              <Button
                className="ml-auto"
                variant={usage.circuit_open || failed ? "secondary" : "ghost"}
                size="sm"
                disabled={probe.isPending}
                onClick={() => probe.mutate()}
              >
                探测恢复
              </Button>
            )}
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
      <ServiceStatusCard />
      <ShortcutsList />
      <AboutCard />
    </>
  );
}
