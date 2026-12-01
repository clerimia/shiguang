import { describe, expect, it } from "vitest";
import {
  cn,
  dayKey,
  firstLine,
  groupByDay,
  shortPath,
  statusLabel,
  statusVariant,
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

  it("labels all statuses used by the UI", () => {
    expect(statusLabel("waiting_approval")).toBe("等待确认");
    expect(statusLabel("processing")).toBe("处理中");
    expect(statusLabel("approved")).toBe("已批准");
    expect(statusLabel("expired")).toBe("已过期");
    expect(statusVariant("done")).toBe("success");
  });

  it("hides the markdown suffix for display", () => {
    expect(shortPath("projects/shiguang.md")).toBe("projects/shiguang");
  });
});
