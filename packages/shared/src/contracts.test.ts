import { describe, expect, it } from "vitest";
import {
  accountSettingsSchema,
  apiErrorSchema,
  approvalResolveSchema,
  approvalSchema,
  artifactCategorySchema,
  artifactDetailSchema,
  artifactListQuerySchema,
  artifactPartSchema,
  artifactRefSchema,
  artifactShareRecordSchema,
  artifactShareStateSchema,
  artifactSummarySchema,
  artifactTypeSchema,
  AVATAR_PRESET_IDS,
  avatarRefSchema,
  avatarUploadResponseSchema,
  bootstrapSchema,
  botSchema,
  botUpdateSchema,
  briefingGenerateRequestSchema,
  briefingListResponseSchema,
  briefingNotificationFor,
  briefingPeriodSchema,
  briefingPreferenceUpdateSchema,
  capabilitiesConfigSchema,
  capabilityTestSchema,
  chatSendSchema,
  createArtifactShareResponseSchema,
  createArtifactShareSchema,
  createMomentSchema,
  createTaskSchema,
  dailyBriefingSchema,
  dedupeArtifactRefs,
  defaultNotificationPreferences,
  discoveredModelSchema,
  executionProfileSchema,
  generalSettingsSchema,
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
  modelAvailabilitySchema,
  modelCapabilitiesSchema,
  modelConfigSchema,
  modelConfigUpdateSchema,
  modelDiscoverRequestSchema,
  modelDiscoverResponseSchema,
  modelTestResponseSchema,
  modelTierModelsSchema,
  modelUnavailableReasonSchema,
  notificationCategory,
  notificationFor,
  onboardingCompleteSchema,
  onboardingStatusSchema,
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
  taskDetailSchema,
  taskStatusPartSchema,
  textPartSchema,
  threadDetailSchema,
  threadSummarySchema,
  taskEffortSchema,
  updateArtifactShareSchema,
  updateMomentSchema,
  userMessageSchema,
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

describe("shared contracts (single-user v1)", () => {
  it("validates single-user bootstrap, bot, general settings, and onboarding contracts (RFC-0007)", () => {
    const parsed = bootstrapSchema.parse({
      owner: {
        display_name: "小明",
        font_scale: "normal",
        updated_at: now,
      },
      bot: {
        name: "拾光",
        avatar_url: null,
        avatar: { kind: "preset", id: "sky-1" },
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      },
      onboarding_status: "completed",
      needs_onboarding: false,
      server_time: now,
    });
    expect(parsed.bot.evening_briefing_time).toBe("21:00");
    expect(parsed.bot.timezone).toBe("Asia/Shanghai");
    expect(parsed.onboarding_status).toBe("completed");
    expect(onboardingStatusSchema.safeParse("pending").success).toBe(true);
    expect(onboardingStatusSchema.safeParse("skipped").success).toBe(true);
    expect(onboardingStatusSchema.safeParse("unknown").success).toBe(false);

    // Strictly reject removed fields (focus_areas, quiet_mode, avatar_url on update)
    expect(
      botSchema.safeParse({
        name: "拾光",
        avatar_url: null,
        focus_areas: ["写作"],
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      }).success,
    ).toBe(false);
    expect(
      botSchema.safeParse({
        name: "拾光",
        avatar_url: null,
        quiet_mode: true,
        briefing_time: "07:30",
        created_at: now,
        updated_at: now,
      }).success,
    ).toBe(false);
    expect(botUpdateSchema.safeParse({ evening_briefing_time: "21:30" }).success).toBe(true);
    expect(botUpdateSchema.safeParse({ evening_briefing_time: "25:00" }).success).toBe(false);
    expect(botUpdateSchema.safeParse({ focus_areas: ["写作"] }).success).toBe(false);
    expect(botUpdateSchema.safeParse({ quiet_mode: false }).success).toBe(false);
    expect(botUpdateSchema.safeParse({ avatar_url: "https://example.com/a.png" }).success).toBe(
      false,
    );
    expect(botUpdateSchema.safeParse({ avatar: { kind: "upload", id: "av_123" } }).success).toBe(
      true,
    );
    expect(
      generalSettingsSchema.safeParse({
        owner_display_name: "小明",
        bot_name: "拾光",
        avatar_url: null,
        avatar: null,
        briefing_time: "07:30",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        font_scale: "normal",
        notifications: defaultNotificationPreferences,
      }).success,
    ).toBe(true);
    expect(
      generalSettingsSchema.safeParse({
        owner_display_name: "小明",
        bot_name: "拾光",
        avatar_url: null,
        focus_areas: [],
        briefing_time: "07:30",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        font_scale: "normal",
        notifications: defaultNotificationPreferences,
      }).success,
    ).toBe(false);
    expect(
      generalSettingsSchema.safeParse({
        owner_display_name: "小明",
        bot_name: "拾光",
        avatar_url: null,
        quiet_mode: true,
        briefing_time: "07:30",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        font_scale: "normal",
        notifications: defaultNotificationPreferences,
      }).success,
    ).toBe(false);

    // Avatar presets & upload response
    expect(AVATAR_PRESET_IDS.length).toBeGreaterThanOrEqual(12);
    expect(AVATAR_PRESET_IDS.some((id) => id.startsWith("sky-"))).toBe(true);
    expect(AVATAR_PRESET_IDS.some((id) => id.startsWith("warm-"))).toBe(true);
    expect(avatarRefSchema.safeParse({ kind: "preset", id: "sky-1", extra: 1 }).success).toBe(
      false,
    );
    expect(avatarRefSchema.safeParse({ kind: "upload", id: "av_1" }).success).toBe(true);
    expect(
      avatarUploadResponseSchema.safeParse({ id: "av_1", avatar_url: "/api/settings/avatar/av_1" })
        .success,
    ).toBe(true);

    // Onboarding discriminated union
    expect(onboardingCompleteSchema.safeParse({ action: "skip" }).success).toBe(true);
    expect(onboardingCompleteSchema.safeParse({ action: "skip", bot_name: "拾光" }).success).toBe(
      false,
    );
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: {
          mode: "initialize",
          expected_version: 1,
          content_md: "# 我对你的了解\n",
        },
      }).success,
    ).toBe(true);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "upload", id: "av_1" },
        profile: { mode: "preserve" },
      }).success,
    ).toBe(true);
    // Reject extra secrets, tickets, or removed fields on onboarding complete
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: { mode: "preserve" },
        api_key: "sk-secret",
      }).success,
    ).toBe(false);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: { mode: "preserve" },
        pairing_code: "pair_ticket",
      }).success,
    ).toBe(false);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: { mode: "initialize", expected_version: 0, content_md: "" },
      }).success,
    ).toBe(false);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "小明",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: { mode: "preserve", content_md: "should-fail" },
      }).success,
    ).toBe(false);
    expect(
      onboardingCompleteSchema.safeParse({
        action: "complete",
        user_display_name: "  ",
        bot_name: "拾光",
        avatar: { kind: "preset", id: "sky-1" },
        profile: { mode: "preserve" },
      }).success,
    ).toBe(false);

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

  it("validates Chat send with text, moment handoff, thread handoff, or versioned artifact refs", () => {
    expect(chatSendSchema.safeParse({}).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: "整理一下" }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_moment_ids: ["mom_1"] }).success).toBe(true);
    expect(chatSendSchema.safeParse({ handoff_thread_ids: ["thr_1"] }).success).toBe(true);
    expect(
      chatSendSchema.safeParse({ artifact_refs: [{ artifact_id: "art_1", version: 2 }] }).success,
    ).toBe(true);
    expect(chatSendSchema.safeParse({ text: "飞书消息", channel: "feishu" }).success).toBe(true);
    expect(
      userMessageSchema.safeParse({
        id: "um_1",
        session_id: "main",
        content: "看这个",
        referenced_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
        turn_id: "turn_1",
        created_at: now,
      }).success,
    ).toBe(true);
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
        artifact_ref: { artifact_id: "art_1", version: 2 },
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
      taskStatusPartSchema.parse({
        type: "task_status",
        task_id: "task_1",
        title: "完成",
        status: "done",
        summary: "ok",
        artifact_ref: { artifact_id: "art_1", version: 3 },
      }).artifact_ref,
    ).toEqual({ artifact_id: "art_1", version: 3 });
    expect(
      textPartSchema.parse({
        type: "text",
        text: "引用",
        source_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
      }).source_artifact_refs,
    ).toEqual([{ artifact_id: "art_1", version: 1 }]);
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
      createTaskSchema.safeParse({
        kind: "one_off",
        title: "查资料",
        prompt: "帮我调研 MCP",
        source_artifact_refs: [{ artifact_id: "art_1", version: 1 }],
        authorized_machine_ids: ["node_1"],
      }).success,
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
        authorized_machine_ids: ["node_1"],
      }).success,
    ).toBe(true);
    expect(taskReplySchema.parse({ text: "顺便加价格对比" })).toEqual({
      text: "顺便加价格对比",
      strategy: "steer",
    });
    expect(
      taskReplySchema.parse({
        text: "完成后补充摘要",
        strategy: "enqueue",
        source_artifact_refs: [{ artifact_id: "art_1", version: 2 }],
        authorized_machine_ids: ["node_1"],
      }).strategy,
    ).toBe("enqueue");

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
      artifact_refs: [{ artifact_id: "art_1", version: 2 }],
      has_unseen_result: false,
      started_at: now,
      completed_at: null,
      updated_at: now,
    });
    expect(run.status).toBe("waiting");
    expect(run.conversation_id).toBe(42);
    expect(run.artifact_refs).toEqual([{ artifact_id: "art_1", version: 2 }]);
    expect(
      taskDetailSchema.safeParse({
        task,
        runs: [run],
        latest_steps: [],
        artifacts: [
          {
            id: "arev_1",
            artifact_id: "art_1",
            version: 1,
            title: "初稿",
            type: "document",
            mime_type: "text/markdown",
            language: null,
            summary: "摘要",
            base_version: null,
            r2_key: null,
            download_url: "/api/artifacts/art_1/versions/1/download",
            size_bytes: 12,
            sha256: "abc",
            change_note: "",
            task_id: "task_1",
            run_id: "run_1",
            source_machine_path: null,
            created_at: now,
          },
        ],
        messages: [],
        user_messages: [],
      }).success,
    ).toBe(true);
  });

  it("validates Artifact, ArtifactRevision, ArtifactRef deduping, category filter, and share schemas (RFC-0008)", () => {
    expect(artifactTypeSchema.safeParse("web").success).toBe(true);
    expect(artifactCategorySchema.safeParse("image").success).toBe(true);
    expect(artifactCategorySchema.safeParse("code").success).toBe(false);

    // Ref validation & deduping
    expect(artifactRefSchema.safeParse({ artifact_id: "art_1", version: 1 }).success).toBe(true);
    expect(
      artifactRefSchema.safeParse({ artifact_id: "art_1", version: 1, extra: true }).success,
    ).toBe(false);
    expect(artifactRefSchema.safeParse({ artifact_id: "art_1", version: 0 }).success).toBe(false);
    expect(
      artifactRefSchema.safeParse({ artifact_id: "art_1", version: Number.MAX_SAFE_INTEGER + 1 })
        .success,
    ).toBe(false);
    expect(
      dedupeArtifactRefs([
        { artifact_id: "art_1", version: 1 },
        { artifact_id: "art_1", version: 2 },
        { artifact_id: "art_1", version: 1 },
        { artifact_id: "art_2", version: 1 },
      ]),
    ).toEqual([
      { artifact_id: "art_1", version: 1 },
      { artifact_id: "art_1", version: 2 },
      { artifact_id: "art_2", version: 1 },
    ]);

    // List query mutual exclusion
    expect(artifactListQuerySchema.safeParse({ type: "web" }).success).toBe(true);
    expect(artifactListQuerySchema.safeParse({ category: "image" }).success).toBe(true);
    expect(artifactListQuerySchema.safeParse({ type: "web", category: "web" }).success).toBe(false);

    // Publish input XOR & revision baseline rules
    expect(
      publishArtifactInputSchema.safeParse({ title: "空内容", type: "document" }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "双来源",
        type: "file",
        content_text: "hi",
        source_machine_path: "outputs/chart.png",
      }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "空文本加路径",
        type: "file",
        content_text: "",
        source_machine_path: "outputs/chart.png",
      }).success,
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
        title: "交互网页",
        type: "web",
        content_text: "<!doctype html><html></html>",
      }).success,
    ).toBe(true);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "导出图",
        type: "file",
        source_machine_path: "outputs/chart.png",
      }).success,
    ).toBe(true);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "新建不允许基线",
        type: "document",
        content_text: "x",
        base_version: 1,
      }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        title: "新建不允许预期头",
        type: "document",
        content_text: "x",
        expected_current_version: 1,
      }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        artifact_id: "art_1",
        title: "修订缺基线",
        type: "document",
        content_text: "x",
      }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        artifact_id: "art_1",
        base_version: 1,
        title: "修订缺预期头",
        type: "document",
        content_text: "x",
      }).success,
    ).toBe(false);
    expect(
      publishArtifactInputSchema.safeParse({
        artifact_id: "art_1",
        base_version: 1,
        expected_current_version: 2,
        title: "修订合法",
        type: "document",
        content_text: "x",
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
        mime_type: "text/x-shellscript",
        language: "bash",
        summary: "自动备份脚本",
        base_version: 1,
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
          mime_type: "text/x-shellscript",
          language: "bash",
          summary: "自动备份脚本",
          base_version: 1,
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
    expect(detail.current_revision.base_version).toBe(1);
    expect(
      artifactPartSchema.safeParse({
        type: "artifact",
        artifact_id: "art_1",
        title: "部署脚本",
        artifact_type: "code",
        version: 2,
      }).success,
    ).toBe(true);

    // Share schemas
    const shareRecord = artifactShareRecordSchema.parse({
      version: 2,
      binding_id: "bind_1",
      updated_at: now,
    });
    expect(
      artifactShareStateSchema.parse({ share_epoch: 1, share: shareRecord }).share?.version,
    ).toBe(2);
    expect(artifactShareStateSchema.parse({ share_epoch: 0, share: null }).share).toBeNull();
    expect(
      createArtifactShareSchema.safeParse({ version: 2, expected_share_epoch: 0 }).success,
    ).toBe(true);
    expect(
      createArtifactShareSchema.safeParse({ version: 2, expected_share_epoch: 0, extra: 1 })
        .success,
    ).toBe(false);
    expect(
      createArtifactShareResponseSchema.safeParse({
        share_epoch: 1,
        share: shareRecord,
        share_path: "/share/tok_abc",
      }).success,
    ).toBe(true);
    expect(updateArtifactShareSchema.safeParse({ version: 3, binding_id: "bind_1" }).success).toBe(
      true,
    );
    expect(
      updateArtifactShareSchema.safeParse({ version: 3, binding_id: "bind_1", token: "x" }).success,
    ).toBe(false);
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

  it("preserves morning/evening Dual Briefing & independent notifications including versioned Artifact links", () => {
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

    expect(
      wsFrameSchema.safeParse({
        type: "briefing.updated",
        date: "2026-12-20",
        period: "evening",
        notify: true,
      }).success,
    ).toBe(true);

    const prefs = { ...defaultNotificationPreferences, enabled: true };
    // Independent briefing notifications
    expect(
      briefingNotificationFor({ date: "2026-12-20", period: "morning", notify: true }, prefs),
    ).toEqual({
      title: "拾光",
      body: "早间简报已送达",
      tag: "briefing:2026-12-20:morning",
      url: "/briefing?date=2026-12-20&period=morning",
    });
    expect(
      briefingNotificationFor({ date: "2026-12-20", period: "evening", notify: true }, prefs),
    ).toEqual({
      title: "拾光",
      body: "晚间简报已送达",
      tag: "briefing:2026-12-20:evening",
      url: "/briefing?date=2026-12-20&period=evening",
    });
    expect(
      briefingNotificationFor({ date: "2026-12-20", period: "evening", notify: false }, prefs),
    ).toBeNull();
    expect(
      briefingNotificationFor(
        { date: "2026-12-20", period: "morning", notify: true },
        { ...prefs, enabled: false },
      ),
    ).toBeNull();
    expect(
      briefingNotificationFor(
        { date: "2026-12-20", period: "morning", notify: true },
        { ...prefs, categories: { ...prefs.categories, briefing: false } },
      ),
    ).toBeNull();

    // Briefing outbox parts no longer trigger notifications
    const briefingOutbox = {
      id: "out_evening",
      target_channel: "chat" as const,
      channel: "web" as const,
      parts: [
        {
          type: "briefing" as const,
          date: "2026-12-20",
          period: "evening" as const,
          highlights: ["今日复盘"],
          pending_reminders: [],
        },
      ],
      lineage: {
        ...lineage,
        trigger_type: "system" as const,
        trigger_source: "evening_briefing",
      },
      notified: true,
      dispatch_status: "pending" as const,
      created_at: now,
    };
    expect(notificationCategory(briefingOutbox)).toBeNull();
    expect(notificationFor(briefingOutbox, prefs)).toBeNull();

    // Onboarding welcome is visible in chat but never notifies
    const onboardingWelcome = {
      id: "out_welcome",
      target_channel: "chat" as const,
      channel: "web" as const,
      parts: [{ type: "text" as const, text: "你好，初次见面。" }],
      lineage: {
        ...lineage,
        trigger_type: "system" as const,
        trigger_source: "onboarding",
      },
      notified: true,
      dispatch_status: "pending" as const,
      created_at: now,
    };
    expect(notificationCategory(onboardingWelcome)).toBeNull();
    expect(notificationFor(onboardingWelcome, prefs)).toBeNull();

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
            version: 3,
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
      url: "/artifacts/art_42?v=3",
    });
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
      configured: true,
      source: "ui",
      masked_key: "sk-****1234",
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      daily_token_budget: null,
      availability: "unverified",
    });
    expect(cfg.tier_models).toEqual({ fast: "", balanced: "", deep: "" });
    expect(cfg.availability).toBe("unverified");

    expect(modelAvailabilitySchema.safeParse("ready").success).toBe(true);
    expect(modelAvailabilitySchema.safeParse("blocked").success).toBe(true);
    expect(modelAvailabilitySchema.safeParse("offline").success).toBe(false);
    for (const reason of [
      "not_configured",
      "auth_failed",
      "invalid_model",
      "insufficient_balance",
      "daily_limit",
      "rate_limited",
      "unavailable",
    ]) {
      expect(modelUnavailableReasonSchema.safeParse(reason).success).toBe(true);
    }

    const cfgWithCaps = modelConfigSchema.parse({
      configured: true,
      source: "ui",
      masked_key: "sk-****1234",
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      daily_token_budget: 100_000,
      availability: "blocked",
      reason: "rate_limited",
      retry_after: 30,
      tier_models: {
        fast: "claude-haiku-4-5",
        balanced: "claude-sonnet-4-6",
        deep: "claude-opus-4-6",
      },
      active_capabilities: caps,
    });
    expect(cfgWithCaps.active_capabilities?.context_window).toBe(200_000);
    expect(cfgWithCaps.tier_models.deep).toBe("claude-opus-4-6");
    expect(cfgWithCaps.reason).toBe("rate_limited");
    expect(cfgWithCaps.retry_after).toBe(30);
    expect(
      modelTestResponseSchema.safeParse({
        ok: false,
        latency_ms: 120,
        model: "claude-sonnet-4-6",
        reason: "auth_failed",
        retry_after: 0,
        error: "invalid key",
      }).success,
    ).toBe(true);
    expect(
      apiErrorSchema.safeParse({
        error: {
          code: "MODEL_UNAVAILABLE",
          message: "rate limited",
          reason: "rate_limited",
          retry_after: 60,
        },
      }).success,
    ).toBe(true);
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
});
