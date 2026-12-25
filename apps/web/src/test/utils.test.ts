import { describe, expect, it } from "vitest";
import {
  artifactTypeLabel,
  cn,
  dayKey,
  firstLine,
  formatBytes,
  formatCompanionSince,
  groupByDay,
  groupByTimeBucket,
  shortPath,
  statusLabel,
  statusVariant,
  stripMarkdownPreview,
} from "../lib/utils";

const at = (day: number, hour: number): string => new Date(2026, 10, day, hour, 0, 0).toISOString();

describe("groupByDay", () => {
  it("groups items by local calendar day and preserves order", () => {
    const items = [
      { id: "a", created_at: at(23, 9) },
      { id: "b", created_at: at(23, 18) },
      { id: "c", created_at: at(22, 20) },
    ];
    const groups = groupByDay(items);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.key).toBe("2026-11-23");
    expect(groups[0]?.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(groups[1]?.items.map((item) => item.id)).toEqual(["c"]);
  });

  it("produces a stable local day key", () => {
    expect(dayKey(at(23, 0))).toBe(dayKey(at(23, 23)));
    expect(dayKey(at(23, 23))).not.toBe(dayKey(at(24, 0)));
  });
});

describe("display helpers", () => {
  it("merges conflicting tailwind classes", () => {
    expect(cn("px-2 text-sm", "px-4")).toBe("text-sm px-4");
  });

  it("takes the first non-empty line and truncates it", () => {
    expect(firstLine("\n\nhello\nworld", 20)).toBe("hello");
    expect(firstLine("abcdefghij", 5)).toBe("abcd…");
  });

  it("labels unified 5-state task statuses and artifact types", () => {
    expect(statusLabel("scheduled")).toBe("待执行");
    expect(statusLabel("queued")).toBe("待执行");
    expect(statusLabel("running")).toBe("进行中");
    expect(statusLabel("waiting")).toBe("待确认");
    expect(statusLabel("done")).toBe("已完成");
    expect(statusLabel("failed")).toBe("失败");
    expect(statusLabel("cancelled")).toBe("已中止");
    expect(statusLabel("skipped")).toBe("已跳过");
    expect(statusLabel("approved")).toBe("已允许");
    expect(statusLabel("expired")).toBe("已过期");
    expect(statusVariant("waiting")).toBe("warning");
    expect(statusVariant("done")).toBe("success");
    expect(artifactTypeLabel("document")).toBe("文档");
    expect(artifactTypeLabel("code")).toBe("代码");
    expect(artifactTypeLabel("data")).toBe("数据");
    expect(artifactTypeLabel("file")).toBe("文件");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("hides the markdown suffix for display", () => {
    expect(shortPath("projects/shiguang.md")).toBe("projects/shiguang");
  });

  it("formats companion creation date", () => {
    expect(formatCompanionSince(at(9, 10))).toBe("2026 年 11 月 9 日");
  });

  it("strips markdown syntax for preview", () => {
    const md = "# 标题\n\n- **重点**内容与 [链接](https://example.com)\n> 引用 `code`";
    expect(stripMarkdownPreview(md, 100)).toBe("标题\n重点内容与 链接\n引用 code");
    expect(stripMarkdownPreview("一二三四五六七八", 5)).toBe("一二三四…");
  });
});

describe("groupByTimeBucket", () => {
  it("groups items into today, yesterday, week, and earlier buckets", () => {
    const now = new Date(2026, 10, 23, 15, 0, 0).getTime();
    const items = [
      { id: "t1", updated_at: at(23, 9) },
      { id: "y1", updated_at: at(22, 18) },
      { id: "w1", updated_at: at(19, 12) },
      { id: "e1", updated_at: at(10, 8) },
    ];
    const groups = groupByTimeBucket(items, (item) => item.updated_at, now);
    expect(groups.map((g) => g.key)).toEqual(["today", "yesterday", "week", "earlier"]);
    expect(groups.map((g) => g.label)).toEqual(["今天", "昨天", "近 7 天", "更早"]);
  });
});
