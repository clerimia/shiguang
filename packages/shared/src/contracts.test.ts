import { describe, expect, it } from "vitest";
import {
  accountSettingsSchema,
  apiErrorSchema,
  approvalResolveSchema,
  approvalSchema,
  artifactCategory,
  artifactDetailSchema,
  artifactListQuerySchema,
  artifactRefSchema,
  artifactRevisionSchema,
  artifactRevisionSummarySchema,
  artifactShareStateSchema,
  createArtifactShareResponseSchema,
  createArtifactShareSchema,
  updateArtifactShareSchema,
  artifactPartSchema,
  artifactSummarySchema,
  bootstrapSchema,
  botSchema,
  botUpdateSchema,
  briefingGenerateRequestSchema,
  briefingListResponseSchema,
  briefingPeriodSchema,
  briefingPreferenceUpdateSchema,
  capabilitiesConfigSchema,
  capabilityTestSchema,
  chatSendSchema,
  createMomentSchema,
  createTaskSchema,
  dailyBriefingSchema,
  defaultNotificationPreferences,
  discoveredModelSchema,
  executionProfileSchema,
  inspectorOverviewSchema,
  MACHINE_PROTOCOL_VERSION,
  machineHeartbeatSchema,
  machineHelloSchema,
  machineRpcRequestSchema,
  machineRpcResponseSchema,
  machineWsFrameSchema,
  mcpServerCreateSchema,
  MEMORY_IMPORT_LIMIT,
  memoryImportFileSchema,
  memoryImportOptionsSchema,
  memorySearchQuerySchema,
  memoryWriteOutcomeSchema,
  messagePartSchema,
  modelCapabilitiesSchema,
  modelAvailabilitySchema,
  modelConfigSchema,
  modelFailureSchema,
  modelStatusSchema,
  modelTestResponseSchema,
  onboardingCompleteSchema,
  taskCallbackSchema,
  taskDetailSchema,
  taskReceiptSchema,
  userMessageSchema,
  modelConfigUpdateSchema,
  modelDiscoverRequestSchema,
  modelDiscoverResponseSchema,
  modelTierModelsSchema,
  notificationFor,
  outboxMessageSchema,
  outboxTargetChannelSchema,
  overlapPolicySchema,
  publishArtifactInputSchema,
  questionPartSchema,
  runConclusionSchema,
  runTraceSchema,
  sessionKindSchema,
  momentAttachmentInputSchema,
  momentAttachmentKindSchema,
  momentAttachmentSchema,
  momentCaptureRequestSchema,
  momentCaptureRotateResponseSchema,
  momentCaptureSettingsSchema,
  momentSchema,
  momentListQuerySchema,
  tagSchema,
  threadDetailSchema,
  threadSummarySchema,
  taskEffortSchema,
  updateMomentSchema,
  taskReplySchema,
  taskRunSchema,
  taskRunStatusSchema,
  taskSchema,
  taskTriggerSchema,
  taskUpdateStrategySchema,
  toolSetSchema,
  triggerKindSchema,
  updateTaskSchema,
  wsFrameSchema,
} from "./index";

const now = new Date().toISOString();

const lineage = {
  turn_id: "turn_1",
  trigger_type: "user_message" as const,
  trigger_source: "chat",
  origin_message_id: "msg_1",
  source_channel: "web" as const,
  is_final: true,
};

describe("first meeting and model availability", () => {
  const complete = {
    action: "complete",
    user_display_name: " 小明 ",
    bot_name: " 拾光 ",
    avatar: { kind: "preset", id: "preset-1" },
    profile: { mode: "initialize", expected_version: 1, content_md: "# 我对你的了解" },
  };

  it("keeps skip empty and requires the entire complete branch", () => {
    expect(onboardingCompleteSchema.parse({ action: "skip" })).toEqual({ action: "skip" });
    expect(onboardingCompleteSchema.parse(complete)).toEqual({
      ...complete,
      user_display_name: "小明",
      bot_name: "拾光",
    });
    const preserve = {
      ...complete,
      avatar: { kind: "upload", id: "upload-2" },
      profile: { mode: "preserve" },
    };
    expect(onboardingCompleteSchema.parse(preserve)).toMatchObject({
      avatar: preserve.avatar,
      profile: preserve.profile,
    });
    for (const key of Object.keys(complete)) {
      expect(onboardingCompleteSchema.safeParse({ ...complete, [key]: undefined }).success).toBe(
        false,
      );
    }
    for (const request of [
      { bot_name: "拾光" },
      { action: "skip", bot_name: "拾光" },
      { action: "skip", profile: { mode: "preserve" } },
      { ...complete, bot_name: " " },
      { ...complete, user_display_name: "名".repeat(41) },
      { ...complete, interests: [] },
      { ...complete, api_key: "extra" },
      { ...complete, installation: {} },
      { ...complete, briefing_time: "07:30" },
      { ...complete, avatar: { ...complete.avatar, url: "extra" } },
      { ...preserve, avatar: { ...preserve.avatar, id: "https://example.org/image" } },
      { ...preserve, avatar: { ...preserve.avatar, owner: "extra" } },
      { ...preserve, profile: { ...preserve.profile, content_md: "" } },
      { ...complete, profile: { ...complete.profile, path: "SOUL.md" } },
      { ...complete, profile: { ...complete.profile, expected_version: 0 } },
      { ...complete, profile: { ...complete.profile, content_md: "a".repeat(200_001) } },
    ]) {
      expect(onboardingCompleteSchema.safeParse(request).success).toBe(false);
    }
    for (const legacy of [{ quiet_mode: true }, { focus_areas: ["写作"] }]) {
      expect(onboardingCompleteSchema.safeParse({ ...complete, ...legacy }).success).toBe(false);
      expect(botUpdateSchema.safeParse(legacy).success).toBe(false);
    }
  });

  it("shares failure reasons and retry delays across config, test and request errors", () => {
    expect(modelAvailabilitySchema.options).toEqual([
      "unconfigured",
      "unverified",
      "ready",
      "blocked",
    ]);
    for (const reason of [
      "not_configured",
      "auth_failed",
      "invalid_model",
      "insufficient_balance",
      "daily_limit",
      "rate_limited",
      "unavailable",
    ]) {
      const failure = { reason, retry_after: 0 };
      expect(modelFailureSchema.parse(failure)).toEqual(failure);
      expect(modelStatusSchema.parse({ availability: "blocked", ...failure })).toMatchObject(
        failure,
      );
      expect(
        modelTestResponseSchema.parse({ ok: false, latency_ms: 1, model: "test", ...failure }),
      ).toMatchObject(failure);
      expect(
        apiErrorSchema.parse({ error: { code: "MODEL_ERROR", message: "重试", ...failure } }).error,
      ).toMatchObject(failure);
    }
    expect(modelStatusSchema.safeParse({ availability: "mock" }).success).toBe(false);
    expect(modelFailureSchema.safeParse({ reason: "unknown" }).success).toBe(false);
    for (const retry_after of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(modelFailureSchema.safeParse({ reason: "rate_limited", retry_after }).success).toBe(
        false,
      );
    }
  });
});

describe("versioned deliveries", () => {
  const first = { artifact_id: "art", version: 1 };
  const refs = [first, { ...first, version: 2 }];

  it("retains two versions of a single artifact in chat, tasks and receipts", () => {
    const chat = { text: "参考", artifact_refs: refs };
    const create = {
      title: "新任务",
      prompt: "参考",
      source_artifact_refs: refs,
      authorized_machine_id: "machine",
      memory_import_path: "notes/raw.md",
      memory_import_attachment_refs: ["media/source"],
    };
    const reply = { text: "参考", source_artifact_refs: refs };
    const receipt = {
      task_id: "task",
      run_id: "run",
      status: "done",
      summary: "完成",
      published_artifact_refs: refs,
    };
    expect(chatSendSchema.parse(chat)).toEqual(chat);
    expect(createTaskSchema.parse(create)).toMatchObject(create);
    expect(taskReplySchema.parse(reply)).toMatchObject(reply);
    expect(taskReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(
      taskCallbackSchema.parse({
        ...receipt,
        title: "完成",
        user_facing_message: null,
        origin_channel: "web",
        target_channel: "web",
        is_scheduled: false,
        created_at: 1,
      }),
    ).toMatchObject(receipt);
    const history = {
      id: "user",
      session_id: "session",
      turn_id: null,
      content: "参考",
      created_at: now,
      referenced_artifact_refs: refs,
    };
    expect(userMessageSchema.parse(history)).toMatchObject(history);
    expect(
      messagePartSchema.parse({ type: "text", text: "参考", source_artifact_refs: refs }),
    ).toMatchObject(reply);
    expect(chatSendSchema.safeParse({ ...chat, artifact_ids: ["art"] }).success).toBe(false);
    expect(
      userMessageSchema.safeParse({ ...history, referenced_artifact_ids: ["art"] }).success,
    ).toBe(false);
    expect(createTaskSchema.safeParse({ ...create, source_artifact_ids: ["art"] }).success).toBe(
      false,
    );
    expect(taskReplySchema.safeParse({ ...reply, prior_artifact_refs: refs }).success).toBe(false);
    expect(
      taskReceiptSchema.safeParse({ ...receipt, published_artifact_ids: ["art"] }).success,
    ).toBe(false);
    expect(taskReceiptSchema.safeParse({ ...receipt, prior_artifact_refs: refs }).success).toBe(
      false,
    );
    expect(chatSendSchema.safeParse({ artifact_refs: [first, first] }).success).toBe(false);
    expect(artifactRefSchema.safeParse({ ...first, title: "extra" }).success).toBe(false);
    for (const version of [undefined, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        chatSendSchema.safeParse({ ...chat, artifact_refs: [first, { ...first, version }] })
          .success,
      ).toBe(false);
    }
  });

  it("requires both revision baselines, one source, and bounded text bytes", () => {
    const draft = { type: "web", title: "页面", content_text: "<p>1</p>" };
    const revision = { ...draft, artifact_id: "art", base_version: 1, expected_current_version: 2 };
    expect(publishArtifactInputSchema.parse(draft)).toEqual(draft);
    expect(publishArtifactInputSchema.parse(revision)).toEqual(revision);
    for (const invalid of [
      { ...draft, source_machine_path: "out.html" },
      { ...draft, base_version: 1 },
      { ...draft, expected_current_version: 1 },
      { ...revision, base_version: undefined },
      { ...revision, expected_current_version: undefined },
      { ...revision, base_version: 3 },
      { ...revision, expected_current_version: Number.MAX_SAFE_INTEGER + 1 },
      { ...draft, content_text: "字".repeat(350_000) },
      { ...draft, content_text: "a".repeat(1_000_001) },
    ]) {
      expect(publishArtifactInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("makes category and exact type mutually exclusive and uses verified MIME", () => {
    expect(artifactListQuerySchema.parse({})).toEqual({});
    expect(artifactListQuerySchema.parse({ type: "web" })).toEqual({ type: "web" });
    for (const category of ["web", "document", "data", "image", "file"]) {
      expect(artifactListQuerySchema.parse({ category })).toEqual({ category });
      expect(artifactListQuerySchema.safeParse({ category, type: "file" }).success).toBe(false);
    }
    expect(artifactListQuerySchema.safeParse({ category: "all" }).success).toBe(false);
    for (const subtype of ["png", "jpeg", "webp", "gif"]) {
      expect(artifactCategory("file", "image/" + subtype)).toBe("image");
    }
    expect(artifactCategory("file", "image/svg+xml")).toBe("file");
    expect(artifactCategory("file", "text/html")).toBe("file");
    expect(artifactCategory("code", "image/png")).toBe("file");
    expect(artifactCategory("web", "text/html")).toBe("web");
  });

  it("separates first publication, rebinding, and link-free state", () => {
    const create = { version: 1, expected_share_epoch: 0 };
    const update = { version: 2, binding_id: "binding" };
    const state = { share_epoch: 1, share: { ...update, updated_at: now } };
    const created = { ...state, url: "/share/" + "a".repeat(43) };
    expect(createArtifactShareSchema.parse(create)).toEqual(create);
    expect(updateArtifactShareSchema.parse(update)).toEqual(update);
    expect(artifactShareStateSchema.parse(state)).toEqual(state);
    expect(artifactShareStateSchema.parse({ share_epoch: 2, share: null }).share).toBeNull();
    expect(createArtifactShareResponseSchema.parse(created)).toEqual(created);
    expect(artifactShareStateSchema.safeParse(created).success).toBe(false);
    expect(
      artifactShareStateSchema.safeParse({
        ...state,
        share: { ...state.share, token_hash: "extra" },
      }).success,
    ).toBe(false);
    expect(
      createArtifactShareSchema.safeParse({ ...create, expected_share_epoch: -1 }).success,
    ).toBe(false);
    expect(createArtifactShareSchema.safeParse({ ...create, ...update }).success).toBe(false);
    expect(updateArtifactShareSchema.safeParse({ ...update, binding_id: " " }).success).toBe(false);
    expect(updateArtifactShareSchema.safeParse({ ...update, version: 0 }).success).toBe(false);
  });
});

describe("shared contracts (single-user v1)", () => {
  it("validates single-user bootstrap and bot schemas", () => {
    const parsed = bootstrapSchema.parse({
      owner: {
        display_name: "小明",
        font_scale: "normal",
        updated_at: now,
      },
      bot: {
        name: "拾光",
        avatar_url: null,
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      },
      needs_onboarding: false,
      onboarding_status: "completed",
      server_time: now,
    });
    expect(parsed.bot.evening_briefing_time).toBe("21:00");
    expect(parsed.bot.timezone).toBe("Asia/Shanghai");
    expect(bootstrapSchema.safeParse({ ...parsed, onboarding_status: "pending" }).success).toBe(
      false,
    );
    expect(botUpdateSchema.safeParse({ evening_briefing_time: "21:30" }).success).toBe(true);
    expect(botUpdateSchema.safeParse({ evening_briefing_time: "25:00" }).success).toBe(false);
    expect(
      accountSettingsSchema.safeParse({ auth_mode: "passcode", session_version: 1 }).success,
    ).toBe(true);
  });

  it("validates Moments, attachments, tags, threads, capture webhook, and handoff", () => {
    expect(createMomentSchema.safeParse({}).success).toBe(false);
    expect(createMomentSchema.safeParse({ content: "  " }).success).toBe(false);
    expect(createMomentSchema.safeParse({ content: "今天想到一个点子" }).success).toBe(true);
    expect(
      createMomentSchema.safeParse({
        attachments: [{ kind: "image", r2_key: "moments/owner/photo.png" }],
      }).success,
    ).toBe(true);
    expect(
      createMomentSchema.safeParse({
        attachments: [{ kind: "link", url: "https://example.com/post" }],
        tags: ["阅读"],
        thread_title: "产品灵感",
        pinned: true,
        happened_at: now,
      }).success,
    ).toBe(true);
    expect(
      createMomentSchema.safeParse({
        attachments: [
          {
            kind: "audio",
            r2_key: "moments/owner/abc.webm",
            mime_type: "audio/webm",
            duration_ms: 4200,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      updateMomentSchema.safeParse({
        pinned: true,
        thread_id: null,
        tags: ["工作"],
        happened_at: now,
      }).success,
    ).toBe(true);

    expect(momentAttachmentKindSchema.safeParse("audio").success).toBe(true);
    expect(momentAttachmentKindSchema.safeParse("video").success).toBe(false);
    expect(
      momentAttachmentInputSchema.safeParse({
        kind: "file",
        r2_key: "moments/owner/doc.pdf",
        filename: "doc.pdf",
        mime_type: "application/pdf",
        size_bytes: 1024,
      }).success,
    ).toBe(true);
    expect(
      momentAttachmentSchema.safeParse({
        id: "att_1",
        r2_key: null,
        kind: "link",
        url: "https://example.com",
        filename: null,
        mime_type: null,
        size_bytes: null,
        duration_ms: null,
        width: null,
        height: null,
        title: "Example",
        domain: "example.com",
      }).success,
    ).toBe(true);

    const tag = tagSchema.parse({
      id: "tag_1",
      name: "读书",
      color_token: null,
      count: 3,
      created_at: now,
    });
    expect(tag.count).toBe(3);

    const threadSummary = threadSummarySchema.parse({
      id: "thr_1",
      title: "产品思考",
      moment_count: 2,
      latest_happened_at: now,
      latest_preview: "最新一条",
      created_at: now,
      updated_at: now,
    });

    const entry = momentSchema.parse({
      id: "mom_1",
      content: "灵感记录",
      thread_id: "thr_1",
      thread_title: "产品思考",
      thread_moment_count: 2,
      attachments: [],
      tags: ["产品"],
      pinned: true,
      happened_at: now,
      client_event_id: "evt_12345678",
      created_at: now,
      updated_at: now,
    });
    expect(entry.thread_moment_count).toBe(2);
    expect(entry.pinned).toBe(true);
    expect(threadDetailSchema.safeParse({ thread: threadSummary, items: [entry] }).success).toBe(
      true,
    );

    expect(momentListQuerySchema.parse({ pinned: "false" }).pinned).toBe(false);
    expect(momentListQuerySchema.parse({ pinned: "true" }).pinned).toBe(true);
    expect(momentListQuerySchema.parse({ kind: "audio", tag: "读书" })).toMatchObject({
      kind: "audio",
      tag: "读书",
    });

    expect(momentCaptureRequestSchema.safeParse({}).success).toBe(false);
    expect(momentCaptureRequestSchema.safeParse({ url: "https://example.com" }).success).toBe(true);
    expect(momentCaptureRequestSchema.safeParse({ content: "快速记录" }).success).toBe(true);

    const captureSettings = momentCaptureSettingsSchema.parse({
      enabled: true,
      token_preview: "sg_cap_****abcd",
      updated_at: now,
      endpoint_path: "/api/moments/capture",
    });
    expect(
      momentCaptureRotateResponseSchema.safeParse({
        token: "sg_cap_0123456789abcdef0123456789abcdef",
        settings: captureSettings,
      }).success,
    ).toBe(true);

    expect(wsFrameSchema.safeParse({ type: "moments.updated" }).success).toBe(true);
  });

  it("validates Chat send with text, moment handoff, thread handoff, or artifact references", () => {
    expect(chatSendSchema.safeParse({}).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "整理一下" }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_moment_ids: ["mom_1"] }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_thread_ids: ["thr_1"] }).success).toBe(true);
    expect(
      chatSendSchema.safeParse({ artifact_refs: [{ artifact_id: "art_1", version: 1 }] }).success,
    ).toBe(true);
    expect(chatSendSchema.safeParse({ text: "飞书消息", channel: "feishu" }).success).toBe(true);
  });

  it("accepts all 7 message part types including artifact and generic approval_request, degrading unknown types to text", () => {
    const parts = [
      {
        type: "text",
        text: "你好",
        source_moment_ids: ["mom_1"],
        source_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
      },
      {
        type: "task_status",
        task_id: "task_1",
        run_id: "run_1",
        title: "调研 VPS 磁盘",
        status: "running",
        summary: "推进中",
      },
      {
        type: "artifact",
        artifact_id: "art_1",
        title: "周报总结",
        artifact_type: "document",
        version: 2,
        summary: "本周进展摘要",
        mime_type: "text/markdown",
        size_bytes: 1204,
        task_id: "task_1",
      },
      {
        type: "approval_request",
        approval_id: "apv_1",
        task_id: "task_1",
        run_id: "run_1",
        tool_name: "machine_exec",
        action_summary: "删除 /opt/shiguang-machine/workspace/tmp 旧缓存",
        risk_level: "high",
        status: "pending",
        expires_at: now,
        payload: { command: "rm -rf ./tmp", cwd: "." },
        editable_fields: [
          { key: "command", label: "执行命令", type: "text", value: "rm -rf ./tmp" },
        ],
      },
      { type: "briefing", date: "2026-12-01", highlights: [], pending_reminders: [] },
      { type: "memory_update", paths: ["MEMORY.md"] },
      { type: "question", text: "要哪一份？", options: ["v1", "v2"] },
      {
        type: "question",
        text: "要覆盖原文件吗？",
        options: ["覆盖", "新建"],
        task_id: "task_1",
        run_id: "run_1",
      },
    ];
    for (const part of parts) {
      expect(messagePartSchema.safeParse(part).success).toBe(true);
    }
    expect(
      questionPartSchema.parse({
        type: "question",
        text: "继续吗？",
        task_id: "task_9",
        run_id: null,
      }),
    ).toMatchObject({ task_id: "task_9", run_id: null });
    const unknown = messagePartSchema.safeParse({ type: "hologram", payload: { x: 1 } });
    expect(unknown.success).toBe(true);
    expect(unknown.data).toEqual({ type: "text", text: JSON.stringify({ payload: { x: 1 } }) });
  });

  it("parses outbox messages with channel, lineage, and multiple parts", () => {
    const parsed = outboxMessageSchema.parse({
      id: "msg_out_1",
      target_channel: "chat:feishu",
      channel: "feishu",
      parts: [
        { type: "text", text: "已完成并交付产出物" },
        {
          type: "artifact",
          artifact_id: "art_1",
          title: "脚本",
          artifact_type: "code",
          version: 1,
        },
      ],
      lineage: { ...lineage, source_channel: "feishu" },
      notified: true,
      dispatch_status: "pending",
      created_at: now,
    });
    expect(parsed.channel).toBe("feishu");
    expect(parsed.target_channel).toBe("chat:feishu");
    expect(parsed.parts).toHaveLength(2);
    expect(outboxTargetChannelSchema.safeParse("chat:web").success).toBe(true);
    expect(outboxTargetChannelSchema.safeParse("chat:feishu").success).toBe(true);
    expect(outboxTargetChannelSchema.safeParse("chat").success).toBe(true);
    expect(outboxTargetChannelSchema.safeParse("task:t_1").success).toBe(true);
    expect(outboxTargetChannelSchema.safeParse("setup:s_1").success).toBe(false);
  });

  it("validates unified Task (one_off & routine) and TaskRun contracts", () => {
    expect(
      createTaskSchema.safeParse({ kind: "one_off", title: "查资料", prompt: "帮我调研 MCP" })
        .success,
    ).toBe(true);
    expect(
      createTaskSchema.safeParse({ kind: "routine", title: "早报", prompt: "总结" }).success,
    ).toBe(false);
    expect(
      createTaskSchema.safeParse({
        kind: "routine",
        title: "每周复盘",
        prompt: "整理本周拾光",
        crons: ["0 20 * * 0"],
        times: ["20:00"],
      }).success,
    ).toBe(true);

    expect(
      createTaskSchema.safeParse({
        kind: "routine",
        title: "单次预约",
        prompt: "提醒我看会议",
        fire_at: now,
        once: true,
        effort: "low",
        target_channel: "feishu",
      }).success,
    ).toBe(true);
    expect(
      updateTaskSchema.safeParse({
        effort: "high",
        target_channel: "web",
        fire_at: null,
      }).success,
    ).toBe(true);
    expect(taskReplySchema.parse({ text: "顺便加价格对比" })).toEqual({
      text: "顺便加价格对比",
      strategy: "steer",
    });
    expect(taskReplySchema.parse({ text: "完成后补充摘要", strategy: "enqueue" }).strategy).toBe(
      "enqueue",
    );

    const trigger = taskTriggerSchema.parse({
      id: "trg_1",
      task_id: "task_1",
      trigger_kind: "cron",
      cron_expr: "0 8 * * *",
      fire_at: null,
      enabled: true,
      next_fire_at: now,
      last_fired_at: null,
    });
    expect(trigger.overlap_policy).toBe("skip");
    expect(trigger.misfire_grace_ms).toBe(1_800_000);
    expect(trigger.target_channel).toBe("web");

    const task = taskSchema.parse({
      id: "task_1",
      kind: "routine",
      title: "每日简报检查",
      prompt: "检查待办",
      status: "scheduled",
      source: "routine_schedule",
      schedule: {
        crons: ["0 8 * * *"],
        times: ["08:00"],
        timezone: "Asia/Shanghai",
        status: "active",
        once: false,
        next_run_at: now,
      },
      latest_run_id: "run_1",
      latest_conclusion: { kind: "success", summary: "无异常" },
      turn_id: "turn_1",
      origin_message_id: null,
      has_unseen_result: false,
      created_at: now,
      updated_at: now,
    });
    expect(task.status).toBe("scheduled");
    expect(task.effort).toBe("medium");
    expect(task.origin_channel).toBe("web");
    expect(task.target_channel).toBe("web");
    expect(task.is_system).toBe(false);
    expect(task.expected_outputs).toEqual([]);
    expect(task.triggers).toEqual([]);

    expect(taskRunStatusSchema.safeParse("skipped").success).toBe(true);
    expect(taskEffortSchema.safeParse("high").success).toBe(true);
    expect(taskUpdateStrategySchema.safeParse("steer").success).toBe(true);
    expect(overlapPolicySchema.safeParse("cancel_previous").success).toBe(true);
    expect(triggerKindSchema.safeParse("once").success).toBe(true);
    expect(sessionKindSchema.safeParse("channel_root").success).toBe(true);
    expect(sessionKindSchema.safeParse("routine_setup").success).toBe(false);
    expect(sessionKindSchema.safeParse("main_chat").success).toBe(false);
    expect(toolSetSchema.safeParse("channel_root").success).toBe(true);
    expect(toolSetSchema.safeParse("routine").success).toBe(false);
    expect(toolSetSchema.safeParse("routine_setup").success).toBe(false);

    const run = taskRunSchema.parse({
      id: "run_1",
      task_id: "task_1",
      conversation_id: 42,
      status: "waiting",
      trigger_type: "routine_schedule",
      trigger_source: "task_1",
      turn_id: "turn_1",
      origin_message_id: null,
      conclusion: null,
      artifact_refs: [{ artifact_id: "art_1", version: 1 }],
      has_unseen_result: false,
      started_at: now,
      completed_at: null,
      updated_at: now,
    });
    expect(run.status).toBe("waiting");
    expect(run.conversation_id).toBe(42);
    expect(run.artifact_refs).toEqual([{ artifact_id: "art_1", version: 1 }]);
    expect(taskRunSchema.safeParse({ ...run, artifact_ids: ["art_1"] }).success).toBe(false);
  });

  it("validates Artifact, ArtifactRevision, and publishArtifactInput", () => {
    expect(
      publishArtifactInputSchema.safeParse({ title: "空内容", type: "document" }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "VPS 分析报告",
        type: "document",
        content_text: "# Report\nOK",
      }).success,
    ).toBe(true);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "导出图",
        type: "file",
        source_machine_path: "outputs/chart.png",
      }).success,
    ).toBe(true);

    const summary = artifactSummarySchema.parse({
      id: "art_1",
      title: "部署脚本",
      type: "code",
      mime_type: "text/x-shellscript",
      language: "bash",
      current_version: 2,
      size_bytes: 512,
      summary: "自动备份脚本",
      task_id: "task_1",
      run_id: "run_1",
      source_machine_path: "scripts/backup.sh",
      created_at: now,
      updated_at: now,
    });
    const detail = artifactDetailSchema.parse({
      artifact: summary,
      current_revision: {
        id: "arev_2",
        artifact_id: "art_1",
        version: 2,
        title: "部署脚本",
        type: "code",
        language: "bash",
        summary: "自动备份脚本",
        base_version: 1,
        source_machine_id: "mach_1",
        mime_type: "text/x-shellscript",
        content_text: "#!/usr/bin/env bash\necho ok\n",
        r2_key: null,
        download_url: "/api/artifacts/art_1/versions/2/download",
        size_bytes: 512,
        sha256: "abc123",
        change_note: "修复路径引号",
        task_id: "task_1",
        run_id: "run_1",
        source_machine_path: "scripts/backup.sh",
        created_at: now,
      },
      revisions: [
        {
          id: "arev_2",
          artifact_id: "art_1",
          version: 2,
          title: "部署脚本",
          type: "code",
          language: "bash",
          summary: "自动备份脚本",
          base_version: 1,
          source_machine_id: "mach_1",
          mime_type: "text/x-shellscript",
          r2_key: null,
          download_url: "/api/artifacts/art_1/versions/2/download",
          size_bytes: 512,
          sha256: "abc123",
          change_note: "修复路径引号",
          task_id: "task_1",
          run_id: "run_1",
          source_machine_path: "scripts/backup.sh",
          created_at: now,
        },
      ],
    });
    expect(detail.current_revision.version).toBe(2);
    const revision = detail.current_revision;
    expect(taskDetailSchema.shape.artifacts.parse(detail.revisions)).toEqual(detail.revisions);
    expect(taskDetailSchema.shape.artifacts.safeParse([summary]).success).toBe(false);
    for (const field of ["title", "type", "language", "summary", "base_version"] as const) {
      expect(artifactRevisionSchema.safeParse({ ...revision, [field]: undefined }).success).toBe(
        false,
      );
    }
    expect(artifactRevisionSchema.safeParse({ ...revision, base_version: null }).success).toBe(
      false,
    );
    expect(artifactRevisionSummarySchema.safeParse({ ...revision, base_version: 2 }).success).toBe(
      false,
    );
    expect(
      artifactRevisionSummarySchema.parse({ ...revision, version: 1, base_version: null }),
    ).not.toHaveProperty("content_text");
    expect(
      artifactPartSchema.safeParse({
        type: "artifact",
        artifact_id: "art_1",
        title: "部署脚本",
        artifact_type: "code",
        version: 2,
      }).success,
    ).toBe(true);
  });

  it("validates generic Approval and Capabilities settings (Feishu, MCP, Skills, VPS Machine, Search)", () => {
    const apv = approvalSchema.parse({
      id: "apv_1",
      session_id: "task_1",
      task_id: "task_1",
      run_id: "run_1",
      tool_name: "machine_exec",
      tool_call_id: "call_1",
      action_summary: "清理临时目录",
      risk_level: "high",
      payload: { command: "rm -rf ./cache" },
      editable_fields: [],
      edited_params: null,
      execution_result: null,
      status: "pending",
      expires_at: now,
      created_at: now,
      resolved_at: null,
    });
    expect(apv.risk_level).toBe("high");
    expect(
      approvalResolveSchema.safeParse({ decision: "approve", note: "已核对路径" }).success,
    ).toBe(true);

    expect(
      mcpServerCreateSchema.safeParse({
        name: "Local Docs MCP",
        url: "http://127.0.0.1:8080/mcp",
        transport: "streamable_http",
      }).success,
    ).toBe(true);
    expect(
      mcpServerCreateSchema.safeParse({
        name: "Insecure Remote",
        url: "http://example.com/mcp",
      }).success,
    ).toBe(false);

    const caps = capabilitiesConfigSchema.parse({
      search: { configured: true, source: "ui", masked_key: "tvly-****1234", enabled: true },
      feishu: {
        configured: true,
        source: "ui",
        enabled: true,
        app_id: "cli_abc",
        masked_app_secret: "****9999",
        masked_verification_token: "****8888",
        masked_encrypt_key: null,
        allowed_open_id: "ou_123456",
      },
      mcp_servers: [],
      skills: [],
      machine: {
        id: "node_1",
        name: "amiri",
        enabled: true,
        status: "online",
        has_token: true,
        masked_token: "sgm_****abcd",
        workspace_root: "/opt/shiguang-machine/workspace",
        hostname: "amiri",
        platform: "linux-x64",
        node_version: "v22.23.5",
        uptime_sec: 1200,
        disk_free_mb: 24500,
        last_heartbeat_at: now,
        created_at: now,
        updated_at: now,
      },
    });
    expect(caps.feishu.webhook_path).toBe("/api/channels/feishu/webhook");
    expect(capabilityTestSchema.safeParse({ capability: "machine" }).success).toBe(true);
    expect(capabilityTestSchema.safeParse({ capability: "feishu", app_id: "cli_1" }).success).toBe(
      true,
    );
  });

  it("validates Memory import, search, write outcomes, execution profiles, and Inspector", () => {
    for (const name of ["a.MD", "a.txt", "a.docx", "a.pdf", "a.jpeg", "图.png", "a.webp"]) {
      expect(memoryImportFileSchema.safeParse({ name, size: MEMORY_IMPORT_LIMIT }).success).toBe(
        true,
      );
    }
    for (const name of ["旧版.doc", "../a.txt", "file", "a.exe"]) {
      expect(memoryImportFileSchema.safeParse({ name, size: 5 }).success).toBe(false);
    }
    expect(memoryImportOptionsSchema.parse({})).toEqual({ organize: true });
    expect(memoryImportOptionsSchema.safeParse({ folder: "instructions" }).success).toBe(false);
    expect(memorySearchQuerySchema.safeParse({ q: "项目" }).success).toBe(true);

    expect(
      memoryWriteOutcomeSchema.safeParse({
        status: "conflict",
        path: "MEMORY.md",
        version: 4,
        expected_version: 3,
      }).success,
    ).toBe(true);

    expect(runConclusionSchema.safeParse({ kind: "partial", summary: "找到两本" }).success).toBe(
      true,
    );
    expect(
      executionProfileSchema.safeParse({
        model_tier: "deep",
        cost_tier: "standard",
        context_baseline: "self_contained",
        tool_set: "task",
      }).success,
    ).toBe(true);
    expect(
      executionProfileSchema.safeParse({
        model_tier: "fast",
        cost_tier: "economy",
        context_baseline: "accumulated",
        tool_set: "channel_root",
      }).success,
    ).toBe(true);
    expect(
      executionProfileSchema.safeParse({
        model_tier: "deep",
        cost_tier: "standard",
        context_baseline: "self_contained",
        tool_set: "routine",
      }).success,
    ).toBe(false);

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
        active_timers: [],
        outbox_recent: [],
        pending_approvals: [],
        run_traces: [],
        latest_dreaming_diffs: [],
        stats: {
          pending_outbox: 0,
          pending_approvals: 0,
          active_tasks: 0,
          artifacts_count: 1,
          memory_files: 3,
        },
      }).success,
    ).toBe(true);
  });

  it("preserves morning/evening Dual Briefing & notifications including Artifact proactive alerts", () => {
    expect(briefingPeriodSchema.safeParse("morning").success).toBe(true);
    expect(briefingPeriodSchema.safeParse("evening").success).toBe(true);
    expect(briefingPeriodSchema.safeParse("noon").success).toBe(false);

    const morningBriefing = dailyBriefingSchema.parse({
      date: "2026-12-20",
      title: "早间简报",
      summary: "要点",
      sections: [],
      highlights: ["要点"],
      pending_reminders: [],
      created_at: now,
      updated_at: now,
    });
    expect(morningBriefing.period).toBe("morning");

    expect(
      botSchema.parse({
        name: "拾光",
        avatar_url: null,
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      }).evening_briefing_time,
    ).toBe("21:00");

    expect(
      briefingListResponseSchema.safeParse({
        briefing_time: "07:30",
        evening_briefing_time: "21:00",
        preference: "早间偏好",
        evening_preference: "晚间偏好",
        items: [morningBriefing],
      }).success,
    ).toBe(true);
    expect(briefingPreferenceUpdateSchema.parse({ preference: "复盘", period: "evening" })).toEqual(
      { preference: "复盘", period: "evening" },
    );
    expect(briefingGenerateRequestSchema.parse({ date: "2026-12-20", period: "evening" })).toEqual({
      date: "2026-12-20",
      period: "evening",
    });

    const prefs = { ...defaultNotificationPreferences, enabled: true };
    const eveningNotice = notificationFor(
      {
        id: "out_evening",
        target_channel: "chat",
        channel: "web",
        parts: [
          {
            type: "briefing",
            date: "2026-12-20",
            period: "evening",
            highlights: ["今日复盘"],
            pending_reminders: [],
          },
        ],
        lineage: {
          ...lineage,
          trigger_type: "system",
          trigger_source: "evening_briefing",
        },
        notified: true,
        dispatch_status: "pending",
        created_at: now,
      },
      prefs,
    );
    expect(eveningNotice).toMatchObject({
      body: "晚间简报已送达",
      url: "/briefing?period=evening",
    });

    const artifactNotice = notificationFor(
      {
        id: "out_art",
        target_channel: "chat",
        channel: "web",
        parts: [
          {
            type: "artifact",
            artifact_id: "art_42",
            title: "调研报告",
            artifact_type: "document",
            version: 1,
          },
        ],
        lineage: {
          ...lineage,
          trigger_type: "background_task",
          trigger_source: "task_1",
        },
        notified: true,
        dispatch_status: "pending",
        created_at: now,
      },
      prefs,
    );
    expect(artifactNotice).toMatchObject({
      body: "你有一条新提醒",
      url: "/artifacts/art_42?v=1",
    });
    expect(
      notificationFor(
        {
          id: "out_task",
          target_channel: "task:task_1",
          channel: "web",
          parts: [
            {
              type: "task_status",
              task_id: "task_1",
              title: "交付",
              summary: "",
              status: "done",
              artifact_ref: { artifact_id: "a/b", version: 2 },
            },
          ],
          lineage: { ...lineage, trigger_type: "background_task" },
          notified: true,
          dispatch_status: "sent",
          created_at: now,
        },
        prefs,
      )?.url,
    ).toBe("/artifacts/a%2Fb?v=2");
  });

  it("validates Brain <-> VPS Machine WebSocket RPC wire protocol frames", () => {
    const hello = machineHelloSchema.parse({
      type: "hello",
      protocolVersion: MACHINE_PROTOCOL_VERSION,
      hostname: "amiri",
      platform: "linux-x64",
      nodeVersion: "v22.23.5",
      workspace: "/opt/shiguang-machine/workspace",
      capabilities: ["read_artifact_bytes"],
    });
    expect(hello.capabilities).toEqual(["read_artifact_bytes"]);
    expect(machineHelloSchema.safeParse({ ...hello, capabilities: undefined }).success).toBe(false);

    const hb = machineHeartbeatSchema.parse({
      type: "heartbeat",
      timestamp: Date.now(),
      hostname: "amiri",
      platform: "linux-x64",
      nodeVersion: "v22.23.5",
      workspace: "/opt/shiguang-machine/workspace",
      uptimeSec: 3600,
      diskFreeMb: 18432,
    });
    expect(machineWsFrameSchema.safeParse(hb).success).toBe(true);

    const requests = [
      { type: "rpc_request", id: "rpc_1", method: "list", params: {} },
      { type: "rpc_request", id: "rpc_2", method: "read", params: { path: "notes.md" } },
      {
        type: "rpc_request",
        id: "rpc_3",
        method: "write",
        params: { path: "out/a.txt", content: "hello" },
      },
      { type: "rpc_request", id: "rpc_4", method: "exec", params: { command: "ls -la" } },
      { type: "rpc_request", id: "rpc_5", method: "stat", params: { path: "notes.md" } },
      {
        type: "rpc_request",
        id: "rpc_6",
        method: "read_artifact_bytes",
        params: { path: "report.pdf" },
      },
    ];
    for (const req of requests) {
      expect(machineRpcRequestSchema.safeParse(req).success).toBe(true);
      expect(machineWsFrameSchema.safeParse(req).success).toBe(true);
    }

    const execResp = machineRpcResponseSchema.parse({
      type: "rpc_response",
      id: "rpc_4",
      ok: true,
      method: "exec",
      result: {
        exitCode: 0,
        signal: null,
        stdout: "total 4\n",
        stderr: "",
        durationMs: 25,
        timedOut: false,
        truncated: false,
      },
    });
    expect(execResp.ok).toBe(true);

    const errResp = machineRpcResponseSchema.parse({
      type: "rpc_response",
      id: "rpc_2",
      ok: false,
      method: "read",
      error: {
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Path escapes workspace jail",
      },
    });
    expect(errResp.ok).toBe(false);

    expect(
      wsFrameSchema.safeParse({
        type: "machine.status_update",
        node_id: "node_1",
        status: "online",
        hostname: "amiri",
        last_heartbeat_at: now,
      }).success,
    ).toBe(true);
  });

  it("validates model discovery, capabilities, and per-tier model config schemas", () => {
    const caps = modelCapabilitiesSchema.parse({
      reasoning: true,
      vision: true,
      context_window: 200_000,
      max_tokens: 16_384,
      thinking_levels: ["low", "medium", "high"],
      cost_input_per_m: 3,
      cost_output_per_m: 15,
    });
    expect(caps.reasoning).toBe(true);

    const discovered = discoveredModelSchema.parse({
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      provider: "anthropic",
      catalog_match: true,
      recommended_tier: "balanced",
      capabilities: caps,
    });
    expect(discovered.recommended_tier).toBe("balanced");

    expect(
      modelDiscoverRequestSchema.safeParse({
        provider: "openai_compatible",
        base_url: "https://relay.example.com/v1",
      }).success,
    ).toBe(true);
    expect(
      modelDiscoverRequestSchema.safeParse({
        base_url: "http://insecure.example.com/v1",
      }).success,
    ).toBe(false);
    expect(
      modelDiscoverRequestSchema.safeParse({
        extra: "not-allowed",
      }).success,
    ).toBe(false);

    expect(
      modelDiscoverResponseSchema.safeParse({
        ok: true,
        source: "endpoint",
        models: [discovered],
      }).success,
    ).toBe(true);
    expect(
      modelDiscoverResponseSchema.safeParse({
        ok: false,
        source: "catalog",
        models: [],
        error: "upstream 404",
      }).success,
    ).toBe(true);

    expect(
      modelTierModelsSchema.safeParse({
        fast: "claude-haiku-4-5",
        deep: "claude-opus-4-6",
      }).success,
    ).toBe(true);
    expect(
      modelConfigUpdateSchema.safeParse({
        provider: "anthropic",
        tier_models: { fast: "claude-haiku-4-5", balanced: "claude-sonnet-4-6" },
      }).success,
    ).toBe(true);

    const cfg = modelConfigSchema.parse({
      availability: "unverified",
      configured: true,
      source: "ui",
      masked_key: "sk-****1234",
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      daily_token_budget: null,
    });
    expect(cfg.tier_models).toEqual({ fast: "", balanced: "", deep: "" });
    const blocked = { availability: "blocked", reason: "rate_limited", retry_after: 12 };
    expect(modelConfigSchema.parse({ ...cfg, ...blocked })).toMatchObject(blocked);
    expect(modelConfigSchema.safeParse({ ...cfg, availability: undefined }).success).toBe(false);

    const cfgWithCaps = modelConfigSchema.parse({
      availability: "ready",
      configured: true,
      source: "ui",
      masked_key: "sk-****1234",
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      daily_token_budget: 100_000,
      tier_models: {
        fast: "claude-haiku-4-5",
        balanced: "claude-sonnet-4-6",
        deep: "claude-opus-4-6",
      },
      active_capabilities: caps,
    });
    expect(cfgWithCaps.active_capabilities?.context_window).toBe(200_000);
    expect(cfgWithCaps.tier_models.deep).toBe("claude-opus-4-6");
    expect(cfg.thinking_level).toBeNull();
    expect(
      modelConfigUpdateSchema.safeParse({
        thinking_level: "high",
      }).success,
    ).toBe(true);
    expect(
      modelConfigUpdateSchema.safeParse({
        thinking_level: "xhigh",
      }).success,
    ).toBe(true);
    expect(
      modelConfigUpdateSchema.safeParse({
        thinking_level: "turbo",
      }).success,
    ).toBe(false);
  });

  it("validates machine role, trust_mode, and pairing installer paths", async () => {
    const shared = await import("./index");
    expect(shared.machineRoleSchema.parse("primary")).toBe("primary");
    expect(shared.machineRoleSchema.parse("companion")).toBe("companion");
    expect(shared.machineTrustModeSchema.parse("autonomous")).toBe("autonomous");
    expect(shared.machineTrustModeSchema.parse("confirm_high_risk")).toBe("confirm_high_risk");
    expect(shared.defaultTrustModeForRole("primary")).toBe("autonomous");
    expect(shared.defaultTrustModeForRole("companion")).toBe("confirm_high_risk");

    expect(
      shared.machineRegisterSchema.safeParse({
        name: "Home VPS",
        role: "primary",
        trust_mode: "autonomous",
      }).success,
    ).toBe(true);
    expect(
      shared.machinePatchSchema.safeParse({
        role: "companion",
        trust_mode: "confirm_high_risk",
      }).success,
    ).toBe(true);
    expect(shared.machinePatchSchema.safeParse({ is_default: true }).success).toBe(false);

    const now = new Date().toISOString();
    const node = shared.machineNodeSchema.parse({
      id: "mach_1",
      name: "Laptop",
      enabled: true,
      status: "offline",
      has_token: false,
      masked_token: null,
      workspace_root: "/workspace",
      hostname: null,
      platform: null,
      node_version: null,
      uptime_sec: null,
      disk_free_mb: null,
      last_heartbeat_at: null,
      created_at: now,
      updated_at: now,
      is_default: true,
    });
    expect(node.role).toBe("companion");
    expect(node.trust_mode).toBe("confirm_high_risk");
    expect(node.is_default).toBe(true);

    const pairing = shared.machinePairingSchema.parse({
      node,
      pairing_code: "pair_123456789012345678901234",
      expires_at: now,
      ws_path: "/api/machine/ws",
    });
    expect(pairing.install_sh_path).toBe("/api/machine/install.sh");
    expect(pairing.install_ps1_path).toBe("/api/machine/install.ps1");
    expect(shared.memoryFolderNameSchema.safeParse("SOUL.md").success).toBe(false);
    expect(shared.memoryFolderNameSchema.safeParse("soul.md").success).toBe(false);
  });

  it("validates browser_handoff message part and view release schemas without sensitive fields", async () => {
    const shared = await import("./index");
    const now = new Date().toISOString();
    const part = shared.messagePartSchema.parse({
      type: "browser_handoff",
      handoff_id: "bh_1",
      node_id: "node_1",
      node_name: "studio",
      space_id: 2,
      task_id: "task_1",
      run_id: "run_1",
      can_view: true,
      can_release: true,
      status: "waiting",
      expires_at: now,
    });
    expect(part).toMatchObject({
      type: "browser_handoff",
      handoff_id: "bh_1",
      node_id: "node_1",
      space_id: 2,
      status: "waiting",
    });
    expect(
      shared.browserHandoffPartSchema.safeParse({
        type: "browser_handoff",
        handoff_id: "bh_1",
        node_id: "node_1",
        node_name: "studio",
        space_id: 3,
        status: "waiting",
        expires_at: now,
      }).success,
    ).toBe(false);
    expect(
      shared.browserHandoffPartSchema.safeParse({
        type: "browser_handoff",
        handoff_id: "bh_1",
        node_id: "node_1",
        node_name: "studio",
        status: "waiting",
        expires_at: now,
        url: "https://secret.example/login",
      }).success,
    ).toBe(false);
    expect(shared.machineViewReleaseRequestSchema.parse({})).toEqual({});
    expect(shared.machineViewReleaseRequestSchema.parse({ handoff_id: "bh_1" })).toEqual({
      handoff_id: "bh_1",
    });
    expect(
      shared.machineViewReleaseRequestSchema.safeParse({ handoff_id: "bh_1", extra: true }).success,
    ).toBe(false);
    expect(shared.machineViewReleaseResponseSchema.parse({ released: true })).toEqual({
      released: true,
    });
    expect(
      shared.machineViewReleaseResponseSchema.parse({
        released: true,
        resumed_handoff_ids: ["bh_1"],
      }),
    ).toEqual({ released: true, resumed_handoff_ids: ["bh_1"] });
  });
});
