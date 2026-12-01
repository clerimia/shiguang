import { describe, expect, it } from "vitest";
import {
  chatSendSchema,
  memoryWriteOutcomeSchema,
  outboxCardSchema,
  routineCreateSchema,
} from "./contracts";

describe("contracts", () => {
  it("requires text or handoff ids when sending a chat message", () => {
    expect(chatSendSchema.safeParse({}).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "整理一下" }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_root_ids: ["atom_1"] }).success).toBe(true);
  });

  it("parses a text bubble outbox card", () => {
    const parsed = outboxCardSchema.safeParse({
      id: "out_1",
      target_channel: "chat",
      render_type: "text_bubble",
      dispatch_status: "pending",
      created_at: new Date().toISOString(),
      payload: { markdown: "你好" },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an invalid cron expression shape", () => {
    expect(
      routineCreateSchema.safeParse({ title: "早报", prompt: "总结", cron_expr: "" }).success,
    ).toBe(false);
  });

  it("describes a memory write outcome including a version conflict", () => {
    expect(
      memoryWriteOutcomeSchema.safeParse({ status: "written", path: "MEMORY.md", version: 2 })
        .success,
    ).toBe(true);
    expect(
      memoryWriteOutcomeSchema.safeParse({
        status: "conflict",
        path: "MEMORY.md",
        version: 4,
        expected_version: 3,
      }).success,
    ).toBe(true);
    expect(
      memoryWriteOutcomeSchema.safeParse({ status: "conflict", path: "MEMORY.md" }).success,
    ).toBe(false);
  });
});
