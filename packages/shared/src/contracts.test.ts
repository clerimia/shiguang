import { describe, expect, it } from "vitest";
import {
  bootstrapSchema,
  chatSendSchema,
  executionProfileSchema,
  inspectorOverviewSchema,
  memoryWriteOutcomeSchema,
  MEMORY_IMPORT_LIMIT,
  memoryImportOptionsSchema,
  memoryImportFileSchema,
  messagePartSchema,
  outboxMessageSchema,
  routineCreateSchema,
  runConclusionSchema,
  runTraceSchema,
  taskSchema,
} from "./contracts";

const lineage = {
  turn_id: "turn_1",
  trigger_type: "user_message",
  trigger_source: "chat",
  origin_message_id: "msg_1",
  is_final: true,
};

describe("contracts", () => {
  it("validates import names, sizes and protected folders before upload", () => {
    for (const name of [
      "a.MD",
      "a.txt",
      "a.docx",
      "a.pdf",
      "a.jpeg",
      "a.jpg",
      "图.png",
      "a.gif",
      "a.webp",
    ])
      expect(memoryImportFileSchema.safeParse({ name, size: MEMORY_IMPORT_LIMIT }).success).toBe(
        true,
      );
    for (const name of ["旧版.doc", "../a.txt", "file", "a.exe"])
      expect(memoryImportFileSchema.safeParse({ name, size: 5 }).success).toBe(false);
    for (const size of [0, MEMORY_IMPORT_LIMIT + 1])
      expect(memoryImportFileSchema.safeParse({ name: "a.md", size }).success).toBe(false);
    expect(memoryImportOptionsSchema.parse({})).toEqual({ organize: true });
    expect(memoryImportOptionsSchema.safeParse({ folder: "instructions" }).success).toBe(false);
  });
  it("requires text or handoff ids when sending a chat message", () => {
    expect(chatSendSchema.safeParse({}).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "整理一下" }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_root_ids: ["atom_1"] }).success).toBe(true);
  });

  it("accepts every part type and degrades an unknown one to plain text", () => {
    const parts = [
      { type: "text", text: "你好" },
      {
        type: "task_status",
        task_id: "task_1",
        title: "查书",
        status: "running",
        summary: "推进中",
      },
      {
        type: "approval_request",
        approval_id: "apv_1",
        workflow_id: null,
        tool_name: "send_email",
        status: "pending",
        expires_at: new Date().toISOString(),
        editable_fields: [],
      },
      { type: "briefing", date: "2026-12-01", highlights: [], pending_reminders: [] },
      { type: "memory_update", paths: ["MEMORY.md"] },
      { type: "question", text: "要哪本？" },
    ];
    for (const part of parts) {
      expect(messagePartSchema.safeParse(part).success).toBe(true);
    }
    const unknown = messagePartSchema.safeParse({ type: "hologram", payload: {} });
    expect(unknown.success).toBe(true);
    expect(unknown.data).toEqual({ type: "text", text: JSON.stringify({ payload: {} }) });
  });

  it("parses an outbox message that carries several parts and its lineage", () => {
    const parsed = outboxMessageSchema.safeParse({
      id: "msg_out_1",
      target_channel: "chat",
      parts: [
        { type: "text", text: "我先拆了个任务" },
        { type: "task_status", task_id: "task_1", title: "查书", status: "running", summary: "" },
      ],
      lineage,
      notified: true,
      dispatch_status: "pending",
      created_at: new Date().toISOString(),
    });
    expect(parsed.success).toBe(true);
  });

  it("keeps the conclusion summary mandatory and the user facing message optional", () => {
    expect(runConclusionSchema.safeParse({ kind: "success", summary: "找到了三本" }).success).toBe(
      true,
    );
    expect(runConclusionSchema.safeParse({ kind: "success" }).success).toBe(false);
    expect(
      runConclusionSchema.safeParse({
        kind: "partial",
        summary: "找到两本",
        user_facing_message: "有两本",
      }).success,
    ).toBe(true);
    expect(runConclusionSchema.safeParse({ kind: "done", summary: "x" }).success).toBe(false);
  });

  it("describes a unified task with its source, conclusion and unread flag", () => {
    const parsed = taskSchema.safeParse({
      id: "task_1",
      title: "查书",
      status: "done",
      source: "agent_delegation",
      routine_id: null,
      conclusion: { kind: "success", summary: "找到三本" },
      turn_id: "turn_1",
      origin_message_id: "msg_1",
      has_unseen_result: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(parsed.success).toBe(true);
    expect(taskSchema.safeParse({ id: "task_1", source: "unknown" }).success).toBe(false);
  });

  it("describes an execution profile with four independent dimensions", () => {
    expect(
      executionProfileSchema.safeParse({
        model_tier: "deep",
        cost_tier: "standard",
        context_baseline: "self_contained",
        tool_set: "routine",
      }).success,
    ).toBe(true);
    expect(
      executionProfileSchema.safeParse({
        model_tier: "deep",
        cost_tier: "standard",
        context_baseline: "cumulative",
        tool_set: "routine",
      }).success,
    ).toBe(false);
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

  it("supports optional steps_count in run_traces and sleeping_tasks in inspectorOverview", () => {
    const now = new Date().toISOString();
    expect(
      runTraceSchema.safeParse({
        id: "run_1",
        session_id: "main",
        trigger_source: "chat",
        batched_event_count: 1,
        steps_count: 3,
        duration_ms: 120,
        tokens_used: 420,
        outcome: "sent",
        production_kind: "success",
        created_at: now,
      }).success,
    ).toBe(true);

    expect(
      inspectorOverviewSchema.safeParse({
        inbox_recent: [],
        active_timers: [],
        outbox_recent: [],
        pending_approvals: [],
        run_traces: [],
        latest_dreaming_diffs: [],
        sleeping_tasks: [
          {
            task_id: 7,
            conversation_id: 1,
            session_id: "main",
            kind: "pi.tool",
            status: "sleeping",
            until: now,
          },
        ],
        stats: {
          pending_events: 0,
          pending_outbox: 0,
          pending_approvals: 0,
          active_tasks: 0,
          memory_files: 2,
        },
      }).success,
    ).toBe(true);
  });

  it("supports optional care_admin_name in bootstrapSchema", () => {
    const now = new Date().toISOString();
    const base = {
      deployment_mode: "household",
      me: {
        id: "u_123456789012345678901",
        email: "mom@example.test",
        display_name: "妈妈",
        role: "member",
        ui_density: "simple",
        font_scale: "large",
        care_visible: true,
        allow_external_tools: false,
        daily_token_limit: null,
        status: "active",
        created_at: now,
        updated_at: now,
      },
      companion: {
        name: "拾光",
        avatar_url: null,
        focus_areas: [],
        quiet_mode: true,
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      },
      needs_onboarding: false,
      server_time: now,
    };
    expect(bootstrapSchema.safeParse(base).success).toBe(true);
    const withAdmin = bootstrapSchema.safeParse({ ...base, care_admin_name: "小明" });
    expect(withAdmin.success).toBe(true);
    expect(withAdmin.data?.care_admin_name).toBe("小明");
  });
});
