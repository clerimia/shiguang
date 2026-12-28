import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs));

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const dayFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "long",
  day: "numeric",
});

const weekdayFormatter = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });

export const formatTime = (iso: string): string => timeFormatter.format(new Date(iso));

export const formatDate = (iso: string): string => {
  const date = new Date(iso);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return sameYear
    ? `${dayFormatter.format(date)} ${weekdayFormatter.format(date)}`
    : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" }).format(
        date,
      );
};

export const formatDateTime = (iso: string): string => `${formatDate(iso)} ${formatTime(iso)}`;

export const dayKey = (iso: string): string => {
  const date = new Date(iso);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")}`;
};

export const dayLabel = (key: string): string => {
  const today = dayKey(new Date().toISOString());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000).toISOString());
  if (key === today) return "今天";
  if (key === yesterday) return "昨天";
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  return `${dayFormatter.format(date)} ${weekdayFormatter.format(date)}`;
};

export const groupByDay = <T extends { created_at: string }>(
  items: T[],
): Array<{ key: string; label: string; items: T[] }> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = dayKey(item.created_at);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.entries()].map(([key, list]) => ({ key, label: dayLabel(key), items: list }));
};

export const timeAgo = (iso: string, now = Date.now()): string => {
  const diff = now - new Date(iso).getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatDate(iso);
};

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

export const statusLabel = (status: string): string => {
  switch (status) {
    case "scheduled":
    case "queued":
    case "pending":
      return "待执行";
    case "running":
    case "started":
      return "进行中";
    case "waiting":
      return "待确认";
    case "done":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已中止";
    case "skipped":
      return "已跳过";
    case "approved":
      return "已允许";
    case "rejected":
      return "已拒绝";
    case "expired":
      return "已过期";
    case "sent":
      return "已投递";
    case "silent":
      return "静默";
    case "deferred":
      return "已挂起";
    case "active":
      return "已启用";
    case "paused":
      return "已暂停";
    case "ended":
      return "已结束";
    default:
      return status;
  }
};

export type StatusVariant =
  "default" | "secondary" | "outline" | "brand" | "success" | "warning" | "danger" | "info";

export const statusVariant = (status: string): StatusVariant => {
  switch (status) {
    case "running":
    case "started":
      return "brand";
    case "waiting":
    case "deferred":
      return "warning";
    case "done":
    case "sent":
    case "approved":
    case "active":
      return "success";
    case "failed":
    case "cancelled":
    case "rejected":
      return "danger";
    case "scheduled":
    case "queued":
    case "pending":
    case "silent":
    case "expired":
    case "paused":
    case "ended":
    default:
      return "secondary";
  }
};

export const artifactTypeLabel = (type: string): string => {
  switch (type) {
    case "web":
      return "网页";
    case "document":
      return "文档";
    case "code":
      return "代码";
    case "data":
      return "数据";
    case "file":
      return "文件";
    default:
      return type;
  }
};

export const artifactTypeDotClass = (type: string): string => {
  switch (type) {
    case "web":
      return "bg-info";
    case "document":
      return "bg-brand";
    case "code":
      return "bg-violet";
    case "data":
      return "bg-warm";
    case "file":
    default:
      return "bg-muted-foreground";
  }
};

export const riskDotClass = (level: string): string => {
  switch (level) {
    case "critical":
    case "high":
      return "bg-destructive";
    case "medium":
      return "bg-warning";
    case "low":
    default:
      return "bg-info";
  }
};

export const firstLine = (value: string, limit = 60): string => {
  const line = value.split("\n").find((item) => item.trim().length > 0) ?? value;
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

export const taskSummary = (task: {
  status: string;
  latest_conclusion?: { summary: string } | null;
}): string => task.latest_conclusion?.summary ?? statusLabel(task.status);

export const sourceLabel = (source: string): string => {
  switch (source) {
    case "user_request":
      return "你交代的";
    case "agent_delegation":
      return "助手拆解的";
    case "routine_schedule":
      return "周期跑的";
    case "follow_up_timer":
      return "定时触发";
    case "briefing_schedule":
      return "每日简报";
    case "dreaming_schedule":
      return "夜间整理";
    default:
      return source;
  }
};

export const shortPath = (path: string): string => path.replace(/\.md$/, "");

export const formatCompanionSince = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
};

export type TimeBucketKey = "today" | "yesterday" | "week" | "earlier";

const TIME_BUCKET_LABEL: Record<TimeBucketKey, string> = {
  today: "今天",
  yesterday: "昨天",
  week: "近 7 天",
  earlier: "更早",
};

const TIME_BUCKET_ORDER: TimeBucketKey[] = ["today", "yesterday", "week", "earlier"];

export const groupByTimeBucket = <T>(
  items: T[],
  getIso: (item: T) => string,
  now = Date.now(),
): Array<{ key: TimeBucketKey; label: string; items: T[] }> => {
  const todayDate = new Date(now);
  const startOfToday = new Date(
    todayDate.getFullYear(),
    todayDate.getMonth(),
    todayDate.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfWeek = startOfToday - 6 * 86_400_000;

  const buckets = new Map<TimeBucketKey, T[]>(TIME_BUCKET_ORDER.map((key) => [key, []]));
  for (const item of items) {
    const time = Date.parse(getIso(item));
    const bucket: TimeBucketKey =
      Number.isNaN(time) || time < startOfWeek
        ? "earlier"
        : time >= startOfToday
          ? "today"
          : time >= startOfYesterday
            ? "yesterday"
            : "week";
    buckets.get(bucket)?.push(item);
  }

  return TIME_BUCKET_ORDER.flatMap((key) => {
    const list = buckets.get(key) ?? [];
    return list.length > 0 ? [{ key, label: TIME_BUCKET_LABEL[key], items: list }] : [];
  });
};

export const stripMarkdownPreview = (md: string, limit = 180): string => {
  const cleaned = md
    .replaceAll(/```[\s\S]*?```/g, " ")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/^\s*\d+\.\s+/, "")
        .replaceAll(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replaceAll(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replaceAll(/[*_`~]/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit - 1).trimEnd()}…`;
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
