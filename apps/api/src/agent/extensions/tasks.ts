import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  type Extension,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type {
  ArtifactRef,
  Channel,
  MessageLineage,
  MessagePart,
  OutboxMessage,
  ProductionKind,
  RunConclusion,
  RunOutcome,
  Task,
  TaskDetail,
  TaskEffort,
  TaskRun,
  TaskRunStatus,
  TaskSource,
  TaskStatus,
  TaskTrigger,
  TaskUpdateStrategy,
  TriggerKind,
} from "@shiguang/shared";
import type { DreamingProgress } from "../../durable/repos/dreaming";
import { isValidCron } from "../../lib/cron";
import { truncate } from "../../lib/text";
import type { MemoryMomentHost } from "./memory-moment";
import {
  extractAssistantText,
  inputRefsSchema,
  mutateRunBuffer,
  previewRuns,
  priorArtifactRefs,
  readActiveRunInputs,
  readMeta,
  resolveLineageFromInputs,
  ShiguangRunBufferDoc,
  textResult,
  VALID_CHANNELS,
  VALID_EFFORTS,
} from "./shared";

export interface TaskExtensionHost extends Pick<MemoryMomentHost, "readRunInputs"> {
  /* Tasks & Schedules (RFC-0004 5+5 Toolset) */
  startTask(input: {
    title: string;
    prompt: string;
    effort?: TaskEffort;
    originChannel: Channel;
    targetChannel?: Channel;
    expectedOutputs?: string[];
    priorArtifactRefs?: ArtifactRef[];
    authorizedMachineId?: string | null;
    turnId: string | null;
    originMessageId: string | null;
  }): Promise<{ task: Task; runId: string; status: TaskRunStatus }>;
  getTaskDetail(
    taskId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<TaskDetail | null>;
  updateTask(
    taskId: string,
    input: {
      message: string;
      strategy?: TaskUpdateStrategy;
      callerChannel: Channel;
      priorArtifactRefs?: ArtifactRef[];
    },
  ): Promise<{
    ok: boolean;
    status: TaskStatus | null;
    runId: string | null;
    mode: "updated_queued" | "steered" | "enqueued" | "reopened" | "not_found" | "blocked";
    note: string;
  }>;
  cancelTask(
    taskId: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: TaskStatus | null; cancelledRuns: number; note: string }>;
  listTasks(filter: {
    query?: string;
    status?: TaskStatus;
    kind?: Task["kind"];
    source?: TaskSource;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      title: string;
      kind: Task["kind"];
      status: TaskStatus;
      source: TaskSource;
      effort: TaskEffort;
      origin_channel: Channel;
      target_channel: Channel;
      is_system: boolean;
      summary: string;
    }>
  >;

  listSchedules(filter: { enabled?: boolean; kind?: TriggerKind; limit?: number }): Promise<
    Array<{
      id: string;
      task_id: string;
      title: string;
      trigger_kind: TriggerKind;
      cron_expr: string | null;
      fire_at: number | null;
      timezone: string;
      target_channel: Channel;
      effort: TaskEffort;
      enabled: boolean;
      is_system: boolean;
      next_fire_at: number | null;
      last_fired_at: number | null;
    }>
  >;
  getScheduleDetail(
    scheduleId: string,
  ): Promise<{ trigger: TaskTrigger; task: Task; recent_runs: TaskRun[] } | null>;
  createSchedule(input: {
    title: string;
    prompt: string;
    triggerKind: TriggerKind;
    cronExpr?: string;
    fireAt?: number;
    timezone: string;
    targetChannel: Channel;
    effort?: TaskEffort;
  }): Promise<{ trigger: TaskTrigger; task: Task; nextRuns: string[] }>;
  updateSchedule(
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      triggerKind?: TriggerKind;
      cronExpr?: string | null;
      fireAt?: number | null;
      timezone?: string;
      enabled?: boolean;
      targetChannel?: Channel;
      effort?: TaskEffort;
    },
  ): Promise<{ trigger: TaskTrigger; task: Task } | null>;
  removeSchedule(scheduleId: string): Promise<{ ok: boolean; reason?: "not_found" | "is_system" }>;

  onTaskRunFinished(payload: {
    taskId: string;
    runId: string;
    title: string;
    status: TaskRunStatus;
    conclusion: RunConclusion;
    publishedArtifactRefs: ArtifactRef[];
    originChannel: Channel;
    targetChannel: Channel;
    isScheduled: boolean;
    hasQuestion: boolean;
    now: number;
  }): Promise<void>;

  /* Outbox & Status Sync */
  postOutboxMessage(input: {
    channel: string;
    sourceChannel?: Channel;
    parts: MessagePart[];
    notified: boolean;
    isFinal: boolean;
    lineage: MessageLineage;
    runAnswerId?: string;
  }): Promise<OutboxMessage>;
  updateRunStatus(runId: string, status: TaskRunStatus, now: number): Promise<void>;
  saveTaskConclusion(runId: string, conclusion: RunConclusion, now: number): Promise<void>;
  syncTaskParts(taskId: string): Promise<void>;
  recordRunTrace(input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
    triggerSource: string;
    batchedEventCount: number;
    stepsCount: number;
    durationMs: number;
    tokensUsed: number;
    outcome: RunOutcome;
    productionKind: ProductionKind | null;
    now: number;
  }): Promise<void>;
  confirmDreamingBatch(batch: DreamingProgress, now: number): Promise<void>;
  notifyDreamingCompleted(runId: string): Promise<void>;
}

export const TASK_TOOL_NAMES = [
  "task_start",
  "task_list",
  "task_get",
  "task_update",
  "task_cancel",
  "schedule_list",
  "schedule_get",
  "schedule_create",
  "schedule_update",
  "schedule_remove",
  "send_message",
  "report_result",
] as const;

export const createTaskExtension = (host: TaskExtensionHost): Extension => {
  /* ---------------------------------------------------------------- */
  /* Tasks 5-toolset (channel_root only) & Schedules 5-toolset         */
  /* ---------------------------------------------------------------- */

  const taskStartTool = defineTool({
    name: "task_start",
    description:
      "创建一次性后台任务并加入派发队列，立即返回 task_id（非阻塞）。只传提炼后的事实与引用，禁拷贝整段聊天记录。",
    parameters: obj({
      title: str({ description: "简短任务标题" }),
      prompt: str({ description: "完整且自包含的任务指令与必要背景" }),
      effort: opt(str({ description: "执行档位：low | medium | high（默认 medium）" })),
      expected_outputs: opt(arr(str({ description: "预期交付物说明" }))),
      prior_artifact_refs: priorArtifactRefs,
    }),
    execute: async (args, api, context) => {
      const refs = inputRefsSchema.safeParse(args.prior_artifact_refs);
      if (!refs.success) return textResult("请提供最多 20 个不重复的交付版本引用。", true);
      const title = args.title.trim();
      const prompt = args.prompt.trim();
      if (!title || !prompt) return textResult("title 与 prompt 都不能为空。", true);
      const rawEffort = args.effort?.trim();
      const effort: TaskEffort =
        rawEffort && (VALID_EFFORTS as readonly string[]).includes(rawEffort)
          ? (rawEffort as TaskEffort)
          : "medium";
      if (rawEffort && !(VALID_EFFORTS as readonly string[]).includes(rawEffort)) {
        return textResult("effort 只能是 low、medium 或 high。", true);
      }

      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const inputs = host.readRunInputs
        ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
        : [];
      const { lineage } = resolveLineageFromInputs(meta, inputs, false);
      const originChannel = meta.targetChannel ?? lineage.source_channel;

      const started = await host.startTask({
        title,
        prompt,
        effort,
        originChannel,
        targetChannel: originChannel,
        ...(args.expected_outputs ? { expectedOutputs: args.expected_outputs } : {}),
        ...(refs.data ? { priorArtifactRefs: refs.data } : {}),
        turnId: lineage.turn_id,
        originMessageId: lineage.origin_message_id,
      });

      await mutateRunBuffer(api, context, (buf) => {
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "task_status",
            task_id: started.task.id,
            run_id: started.runId,
            title: started.task.title,
            status: started.task.status,
            summary: started.task.latest_conclusion?.summary ?? "已进入后台队列",
          }),
        ];
      });
      return textResult(
        `已创建后台任务 ${started.task.id}（${started.task.title}，档位=${effort}，状态=${started.status}），完成后会回流到此会话。`,
      );
    },
  });

  const taskListTool = defineTool({
    name: "task_list",
    description: "查询全局任务与最近结论摘要（支持跨端查找已有任务以便续聊）。",
    replay: "safe",
    parameters: obj({
      query: opt(str({ description: "按标题或内容关键词检索" })),
      status: opt(str({ description: "queued | running | waiting | done | failed | cancelled" })),
      kind: opt(str({ description: "one_off | routine" })),
      limit: opt(int({ minimum: 1, maximum: 30 })),
    }),
    execute: async (args) => {
      const tasks = await host.listTasks({
        ...(args.query?.trim() ? { query: args.query.trim() } : {}),
        ...(args.status ? { status: args.status as TaskStatus } : {}),
        ...(args.kind ? { kind: args.kind as Task["kind"] } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      if (tasks.length === 0) return textResult("没有符合条件的任务。");
      return textResult(
        tasks
          .map(
            (t) =>
              `- [${t.status}] ${t.title}（${t.id}，${t.kind}，档位=${t.effort}，来源=${t.origin_channel}）：${t.summary}`,
          )
          .join("\n"),
      );
    },
  });

  const taskGetTool = defineTool({
    name: "task_get",
    description: "读取单条任务详情：目标、状态、步骤轨迹、关联产出物与最近几轮对话。",
    replay: "safe",
    parameters: obj({
      task_id: str({ description: "任务 ID" }),
      limit: opt(int({ minimum: 1, maximum: 50 })),
      cursor: opt(str()),
    }),
    execute: async (args) => {
      const detail = await host.getTaskDetail(args.task_id.trim(), {
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
      });
      if (!detail) return textResult(`任务不存在：${args.task_id}`, true);
      const { task, messages, artifacts, runs } = detail;
      const lines = [
        `# ${task.title}（${task.id}）`,
        `- 状态：${task.status} · 类型：${task.kind} · 档位：${task.effort}`,
        `- 来源：${task.origin_channel} · 目标回流：${task.target_channel}`,
        `- 指令：${truncate(task.prompt, 1200)}`,
      ];
      if (task.latest_conclusion) {
        lines.push(
          `- 最新结论（${task.latest_conclusion.kind}）：${truncate(task.latest_conclusion.summary, 800)}`,
        );
      }
      if (artifacts.length > 0) {
        lines.push(
          `- 关联产出物：${artifacts.map((a) => `${a.title}(${a.artifact_id}, v${a.version})`).join("、")}`,
        );
      }
      if (runs.length > 0) {
        lines.push(
          `- 最近运行：${runs
            .slice(0, 5)
            .map((r) => `${r.id}[${r.status}]`)
            .join("、")}`,
        );
      }
      if (messages.length > 0) {
        lines.push("- 最近消息：");
        for (const msg of messages.slice(-6)) {
          const text = msg.parts
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join(" ");
          if (text) lines.push(`  - ${truncate(text, 300)}`);
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  const taskUpdateTool = defineTool({
    name: "task_update",
    description:
      "向排队/运行中任务发送中途指令（steer 软纠偏保进度 / enqueue 完成后追加），或唤醒已 done 的一次性任务原会话续聊。仅代表指令已提交，不代表已完成。",
    parameters: obj({
      task_id: str({ description: "目标任务 ID" }),
      message: str({ description: "纠偏、追加或续聊内容" }),
      strategy: opt(str({ description: "steer（默认，软纠偏）| enqueue（完成后追加）" })),
      prior_artifact_refs: priorArtifactRefs,
    }),
    execute: async (args, api, context) => {
      const refs = inputRefsSchema.safeParse(args.prior_artifact_refs);
      if (!refs.success) return textResult("请提供最多 20 个不重复的交付版本引用。", true);
      const taskId = args.task_id.trim();
      const message = args.message.trim();
      if (!taskId || !message) return textResult("task_id 与 message 都不能为空。", true);
      const rawStrategy = args.strategy?.trim();
      if (rawStrategy && rawStrategy !== "steer" && rawStrategy !== "enqueue") {
        return textResult("strategy 只能是 steer 或 enqueue。", true);
      }
      const strategy: TaskUpdateStrategy = rawStrategy === "enqueue" ? "enqueue" : "steer";
      const meta = await readMeta(api, context);
      const res = await host.updateTask(taskId, {
        message,
        strategy,
        callerChannel: meta.targetChannel ?? meta.sourceChannel,
        ...(refs.data ? { priorArtifactRefs: refs.data } : {}),
      });
      if (!res.ok) return textResult(res.note, true);
      return textResult(
        `已向任务 ${taskId} 提交指令（方式=${res.mode}，当前状态=${res.status ?? "unknown"}）：${res.note}（注意：尚未执行完成，请勿提前宣称已完成）。`,
      );
    },
  });

  const taskCancelTool = defineTool({
    name: "task_cancel",
    description: "硬中止排队中或运行中的任务并拒绝其未决审批。仅代表已发起中止。",
    parameters: obj({
      task_id: str({ description: "目标任务 ID" }),
      reason: opt(str({ description: "取消原因" })),
    }),
    execute: async (args) => {
      const taskId = args.task_id.trim();
      if (!taskId) return textResult("task_id 不能为空。", true);
      const res = await host.cancelTask(taskId, args.reason?.trim() || undefined);
      if (!res.ok) return textResult(res.note, true);
      return textResult(`已中止任务 ${taskId}（取消运行数=${res.cancelledRuns}）：${res.note}`);
    },
  });

  const scheduleListTool = defineTool({
    name: "schedule_list",
    description: "列出所有定时触发规则（含 once、cron 与受保护的系统节律及其下次触发时刻）。",
    replay: "safe",
    parameters: obj({
      enabled: opt(bool()),
      kind: opt(str({ description: "once | cron" })),
      limit: opt(int({ minimum: 1, maximum: 50 })),
    }),
    execute: async (args) => {
      if (args.kind && args.kind !== "once" && args.kind !== "cron") {
        return textResult("kind 只能是 once 或 cron。", true);
      }
      const items = await host.listSchedules({
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.kind ? { kind: args.kind as TriggerKind } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      if (items.length === 0) return textResult("当前没有匹配的定时规则。");
      return textResult(
        items
          .map((s) => {
            const spec =
              s.trigger_kind === "cron"
                ? `cron=${s.cron_expr ?? ""}`
                : `once=${s.fire_at ? new Date(s.fire_at).toISOString() : ""}`;
            const next = s.next_fire_at ? new Date(s.next_fire_at).toISOString() : "无";
            const flags = `${s.enabled ? "启用" : "停用"}${s.is_system ? " · 系统内置" : ""}`;
            return `- [${flags}] ${s.title}（schedule_id=${s.id}, ${spec}, 推送端=${s.target_channel}, 档位=${s.effort}, 下次=${next}）`;
          })
          .join("\n"),
      );
    },
  });

  const scheduleGetTool = defineTool({
    name: "schedule_get",
    description: "查看单条定时规则的完整配置、目标 Channel 与最近运行记录。",
    replay: "safe",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
    }),
    execute: async (args) => {
      const detail = await host.getScheduleDetail(args.schedule_id.trim());
      if (!detail) return textResult(`定时规则不存在：${args.schedule_id}`, true);
      const { trigger, task, recent_runs } = detail;
      const lines = [
        `# ${task.title}（schedule_id=${trigger.id}, task_id=${task.id}）`,
        `- 类型：${trigger.trigger_kind} · 状态：${trigger.enabled ? "启用" : "停用"}${task.is_system ? " · 系统内置（禁止删除）" : ""}`,
        trigger.trigger_kind === "cron"
          ? `- Cron：${trigger.cron_expr ?? "未设"}（${trigger.timezone}）`
          : `- 触发时刻：${trigger.fire_at ? new Date(trigger.fire_at).toISOString() : "未设"}（${trigger.timezone}）`,
        `- 推送端：${trigger.target_channel} · 档位：${task.effort} · 重叠策略：${trigger.overlap_policy}`,
        `- 下次触发：${trigger.next_fire_at ? new Date(trigger.next_fire_at).toISOString() : "无"}`,
        `- 指令：${truncate(task.prompt, 1000)}`,
      ];
      if (recent_runs.length > 0) {
        lines.push(
          `- 最近运行：${recent_runs
            .slice(0, 5)
            .map((r) => `${r.id}[${r.status}]`)
            .join("、")}`,
        );
      }
      return textResult(lines.join("\n"));
    },
  });

  const scheduleCreateTool = defineTool({
    name: "schedule_create",
    description:
      "创建单次预约（once）或周期定时任务（cron）。周期任务未传 confirm=true 时先返回频率与未来 3 次触发时刻预览，确认后再带 confirm=true 落库。",
    parameters: obj({
      title: str({ description: "简短标题" }),
      prompt: str({ description: "触发时要执行的完整指令" }),
      schedule: obj({
        kind: str({ description: "once | cron" }),
        expression: opt(str({ description: "5 字段 cron 表达式（kind=cron 时必填）" })),
        at: opt(str({ description: "ISO-8601 触发时刻（kind=once 时必填）" })),
        timezone: opt(str({ description: "IANA 时区，默认随用户设置" })),
      }),
      target_channel: opt(str({ description: "web | feishu（默认当前所在端）" })),
      effort: opt(str({ description: "low | medium | high（默认 medium）" })),
      confirm: opt(bool({ description: "周期任务预览后传 true 正式落库" })),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const title = args.title.trim();
      const prompt = args.prompt.trim();
      if (!title || !prompt) return textResult("title 与 prompt 都不能为空。", true);

      const rawKind = args.schedule.kind.trim();
      if (rawKind !== "once" && rawKind !== "cron") {
        return textResult("schedule.kind 只能是 once 或 cron。", true);
      }
      const triggerKind = rawKind as TriggerKind;
      const timezone = args.schedule.timezone?.trim() || meta.timezone;

      const rawChannel = args.target_channel?.trim();
      if (rawChannel && !(VALID_CHANNELS as readonly string[]).includes(rawChannel)) {
        return textResult("target_channel 只能是 web 或 feishu。", true);
      }
      const targetChannel: Channel = rawChannel ? (rawChannel as Channel) : meta.targetChannel;

      const rawEffort = args.effort?.trim();
      if (rawEffort && !(VALID_EFFORTS as readonly string[]).includes(rawEffort)) {
        return textResult("effort 只能是 low、medium 或 high。", true);
      }
      const effort: TaskEffort = rawEffort ? (rawEffort as TaskEffort) : "medium";

      if (triggerKind === "cron") {
        const cronExpr = args.schedule.expression?.trim();
        if (!cronExpr || !isValidCron(cronExpr)) {
          return textResult("kind=cron 时必须提供合法的 5 字段 expression。", true);
        }
        const runs = previewRuns([cronExpr], timezone);
        if (args.confirm !== true) {
          return textResult(
            `待确认的周期安排：「${title}」\n频率：${cronExpr}（${timezone}） · 推送端：${targetChannel} · 档位：${effort}\n未来 3 次运行：${runs.join("、")}\n请向用户复述确认后，再带 confirm=true 调用一次。`,
          );
        }
        const created = await host.createSchedule({
          title,
          prompt,
          triggerKind: "cron",
          cronExpr,
          timezone,
          targetChannel,
          effort,
        });
        return textResult(
          `已创建周期任务「${created.task.title}」（schedule_id=${created.trigger.id}，${cronExpr}，推送端=${targetChannel}）。`,
        );
      }

      const atRaw = args.schedule.at?.trim();
      const fireAt = atRaw ? Date.parse(atRaw) : Number.NaN;
      if (!Number.isFinite(fireAt)) {
        return textResult("kind=once 时必须提供合法的 ISO-8601 at 时间。", true);
      }
      if (fireAt < api.now()) {
        return textResult("schedule.at 不能早于当前时间。", true);
      }
      const created = await host.createSchedule({
        title,
        prompt,
        triggerKind: "once",
        fireAt,
        timezone,
        targetChannel,
        effort,
      });
      return textResult(
        `已创建单次预约「${created.task.title}」（schedule_id=${created.trigger.id}，触发时刻=${new Date(fireAt).toISOString()}，推送端=${targetChannel}）。`,
      );
    },
  });

  const scheduleUpdateTool = defineTool({
    name: "schedule_update",
    description:
      "修改定时规则、启停（enabled=false/true）、档位或推送目标 Channel。改时间时需整块替换 schedule。",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
      title: opt(str()),
      prompt: opt(str()),
      schedule: opt(
        obj({
          kind: str({ description: "once | cron" }),
          expression: opt(str()),
          at: opt(str()),
          timezone: opt(str()),
        }),
      ),
      enabled: opt(bool()),
      target_channel: opt(str({ description: "web | feishu" })),
      effort: opt(str({ description: "low | medium | high" })),
    }),
    execute: async (args, api, context) => {
      const scheduleId = args.schedule_id.trim();
      if (!scheduleId) return textResult("schedule_id 不能为空。", true);
      const meta = await readMeta(api, context);

      const patch: Parameters<TaskExtensionHost["updateSchedule"]>[1] = {};
      if (args.title !== undefined) patch.title = args.title.trim();
      if (args.prompt !== undefined) patch.prompt = args.prompt.trim();
      if (args.enabled !== undefined) patch.enabled = args.enabled;
      if (args.target_channel !== undefined) {
        const ch = args.target_channel.trim();
        if (!(VALID_CHANNELS as readonly string[]).includes(ch)) {
          return textResult("target_channel 只能是 web 或 feishu。", true);
        }
        patch.targetChannel = ch as Channel;
      }
      if (args.effort !== undefined) {
        const ef = args.effort.trim();
        if (!(VALID_EFFORTS as readonly string[]).includes(ef)) {
          return textResult("effort 只能是 low、medium 或 high。", true);
        }
        patch.effort = ef as TaskEffort;
      }
      if (args.schedule) {
        const rawKind = args.schedule.kind.trim();
        if (rawKind !== "once" && rawKind !== "cron") {
          return textResult("schedule.kind 只能是 once 或 cron。", true);
        }
        patch.triggerKind = rawKind as TriggerKind;
        patch.timezone = args.schedule.timezone?.trim() || meta.timezone;
        if (rawKind === "cron") {
          const expr = args.schedule.expression?.trim();
          if (!expr || !isValidCron(expr)) {
            return textResult("kind=cron 时必须提供合法的 5 字段 expression。", true);
          }
          patch.cronExpr = expr;
          patch.fireAt = null;
        } else {
          const atRaw = args.schedule.at?.trim();
          const fireAt = atRaw ? Date.parse(atRaw) : Number.NaN;
          if (!Number.isFinite(fireAt)) {
            return textResult("kind=once 时必须提供合法的 ISO-8601 at 时间。", true);
          }
          patch.fireAt = fireAt;
          patch.cronExpr = null;
        }
      }

      const updated = await host.updateSchedule(scheduleId, patch);
      if (!updated) return textResult(`定时规则不存在：${scheduleId}`, true);
      return textResult(
        `已更新定时规则 ${updated.trigger.id}（${updated.task.title}，enabled=${updated.trigger.enabled}，推送端=${updated.trigger.target_channel}）。`,
      );
    },
  });

  const scheduleRemoveTool = defineTool({
    name: "schedule_remove",
    description: "删除用户自建的定时任务规则（禁止删除系统内置节律）。",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
    }),
    execute: async (args) => {
      const scheduleId = args.schedule_id.trim();
      if (!scheduleId) return textResult("schedule_id 不能为空。", true);
      const res = await host.removeSchedule(scheduleId);
      if (!res.ok) {
        if (res.reason === "is_system") {
          return textResult(
            "系统内置节律受保护，禁止删除；可用 schedule_update 调整时间、推送端或启停。",
            true,
          );
        }
        return textResult(`定时规则不存在：${scheduleId}`, true);
      }
      return textResult(`已删除定时规则 ${scheduleId}。`);
    },
  });

  const sendMessageTool = defineTool({
    name: "send_message",
    description: "在本次产出里追加一段说明文字（并入同一条消息）。",
    parameters: obj({ markdown: str() }),
    execute: async (args, api, context) => {
      const markdown = args.markdown.trim();
      if (!markdown) return textResult("markdown 不能为空。");
      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const inputs = host.readRunInputs
        ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
        : [];
      const { sourceMomentIds, sourceArtifactRefs } = resolveLineageFromInputs(meta, inputs, false);
      await mutateRunBuffer(api, context, (buf) => {
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "text",
            text: markdown,
            ...(sourceMomentIds.length > 0 ? { source_moment_ids: sourceMomentIds } : {}),
            ...(sourceArtifactRefs.length ? { source_artifact_refs: sourceArtifactRefs } : {}),
          }),
        ];
      });
      return textResult("已并入本次产出。");
    },
  });

  const reportResultTool = defineTool({
    name: "report_result",
    description: "结束本轮运行并交付结论。summary 必填；user_facing_message 决定是否投递给用户。",
    parameters: obj({
      kind: opt(str()),
      summary: opt(str()),
      user_facing_message: opt(str()),
      question: opt(obj({ text: str(), options: opt(arr(str())) })),
    }),
    execute: async (args, api, context) => {
      const kind = args.kind ?? "";
      if (!["success", "partial", "degraded", "failed"].includes(kind)) {
        return textResult("kind 只能是 success、partial、degraded 或 failed。", true);
      }
      const summary = (args.summary ?? "").trim();
      if (!summary) return textResult("summary 不能为空。", true);
      const userFacing = (args.user_facing_message ?? "").trim();
      const questionText = args.question?.text.trim() ?? "";
      const questionOptions = Array.isArray(args.question?.options)
        ? args.question.options.map((item) => item.trim()).filter(Boolean)
        : [];
      const meta = await readMeta(api, context);
      await mutateRunBuffer(api, context, (buf) => {
        buf.conclusion = {
          kind: kind as ProductionKind,
          summary,
          user_facing_message: userFacing.length > 0 ? userFacing : null,
        };
        if (questionText) {
          buf.parts = [
            ...buf.parts,
            copyJson({
              type: "question",
              text: questionText,
              ...(questionOptions.length > 0 ? { options: questionOptions } : {}),
              ...(meta.kind === "task" ? { task_id: meta.taskId, run_id: meta.runId || null } : {}),
            }),
          ];
        }
      });
      return {
        output: [{ type: "text" as const, text: "结论已记录。" }],
        control: { terminate: true },
      };
    },
  });

  const lifecycleHooks = hook(GenerationTask, {
    afterRun: async (run, api, context) => {
      const meta = await readMeta(api, context);
      const buf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const activeBuf = buf && buf.runKey === String(run.first) ? buf : undefined;

      const { inputs, callbacks, assistantSteps, tokensUsed } = await readActiveRunInputs(
        api,
        Number(run.first),
        Number(run.last),
        context,
      );
      const {
        lineage,
        sourceMomentIds,
        sourceArtifactRefs,
        batchedCount: inputCount,
      } = resolveLineageFromInputs(meta, inputs, true);
      const batchedCount = Math.max(inputCount, inputs.length + callbacks.length);

      let conclusion: RunConclusion;
      if (activeBuf?.conclusion) {
        conclusion = {
          kind: activeBuf.conclusion.kind,
          summary: activeBuf.conclusion.summary,
          ...(activeBuf.conclusion.user_facing_message
            ? { user_facing_message: activeBuf.conclusion.user_facing_message }
            : {}),
        };
      } else {
        const answerEntry = await api.entry(AssistantEntry, run.answer, context);
        const spoken = extractAssistantText(
          answerEntry?.model?.[0] as AssistantMessage | undefined,
        ).trim();
        conclusion = spoken
          ? { kind: "success", summary: spoken, user_facing_message: spoken }
          : { kind: "success", summary: "本轮没有产生结论。" };
      }

      const now = api.now();
      const startedAt = activeBuf?.startedAt || inputs[0]?.created_at || now;
      const durationMs = Math.max(0, now - startedAt);
      const traceId = `run_${Number(api.conversationId)}_${Number(run.first)}`;
      const runAnswerId = `${Number(api.conversationId)}:${Number(run.answer)}`;

      if (meta.kind === "dreaming") {
        await host.saveTaskConclusion(meta.runId, conclusion, now);
        await host.updateRunStatus(meta.runId, "done", now);
        await host.recordRunTrace({
          id: traceId,
          sessionId: meta.sessionId,
          taskId: meta.taskId,
          runId: meta.runId,
          triggerSource: "dreaming",
          batchedEventCount: 0,
          stepsCount: assistantSteps,
          durationMs,
          tokensUsed,
          outcome: "silent",
          productionKind: conclusion.kind,
          now,
        });
        if (meta.dreamingProgress && conclusion.kind === "success") {
          await host.confirmDreamingBatch(meta.dreamingProgress, now);
        }
        await host.notifyDreamingCompleted(meta.runId);
        await host.onTaskRunFinished({
          taskId: meta.taskId,
          runId: meta.runId,
          title: meta.title,
          status: "done",
          conclusion,
          publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
          originChannel: meta.sourceChannel,
          targetChannel: meta.targetChannel,
          isScheduled: true,
          hasQuestion: false,
          now,
        });
        return;
      }

      const userFacing = conclusion.user_facing_message?.trim() ?? "";
      const bufferedParts = (activeBuf?.parts ?? []) as MessagePart[];
      const hasQuestion = meta.kind === "task" && bufferedParts.some((p) => p.type === "question");
      const parts: MessagePart[] = [];
      if (userFacing) {
        parts.push(
          copyJson({
            type: "text",
            text: userFacing,
            ...(sourceMomentIds.length > 0 ? { source_moment_ids: sourceMomentIds } : {}),
            ...(sourceArtifactRefs.length ? { source_artifact_refs: sourceArtifactRefs } : {}),
          }) as MessagePart,
        );
      }
      parts.push(...bufferedParts);

      if (meta.kind === "task") {
        if (parts.length > 0) {
          await host.postOutboxMessage({
            channel: `task:${meta.taskId}`,
            sourceChannel: meta.targetChannel,
            parts,
            notified: false,
            isFinal: !hasQuestion,
            lineage,
            runAnswerId,
          });
        }
        if (hasQuestion) {
          const questionParts = bufferedParts.filter((p) => p.type === "question");
          const projectedParts: MessagePart[] = userFacing
            ? [copyJson({ type: "text", text: userFacing }) as MessagePart, ...questionParts]
            : questionParts;
          await host.postOutboxMessage({
            channel: `chat:${meta.targetChannel}`,
            sourceChannel: meta.targetChannel,
            parts: projectedParts,
            notified: true,
            isFinal: false,
            lineage: { ...lineage, source_channel: meta.targetChannel, is_final: false },
            runAnswerId: `${runAnswerId}:chat`,
          });
          await host.saveTaskConclusion(meta.runId, conclusion, now);
          await host.updateRunStatus(meta.runId, "waiting", now);
          await host.syncTaskParts(meta.taskId);
          await host.onTaskRunFinished({
            taskId: meta.taskId,
            runId: meta.runId,
            title: meta.title,
            status: "waiting",
            conclusion,
            publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
            originChannel: meta.sourceChannel,
            targetChannel: meta.targetChannel,
            isScheduled: meta.isScheduled,
            hasQuestion: true,
            now,
          });
        } else {
          await host.saveTaskConclusion(meta.runId, conclusion, now);
          await host.updateRunStatus(meta.runId, "done", now);
          await host.syncTaskParts(meta.taskId);
          await host.onTaskRunFinished({
            taskId: meta.taskId,
            runId: meta.runId,
            title: meta.title,
            status: "done",
            conclusion,
            publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
            originChannel: meta.sourceChannel,
            targetChannel: meta.targetChannel,
            isScheduled: meta.isScheduled,
            hasQuestion: false,
            now,
          });
        }
      } else {
        const notified =
          meta.inTimeline ||
          (meta.notifyToTimeline &&
            (Boolean(userFacing) ||
              lineage.trigger_source === "memory_import" ||
              bufferedParts.some((p) => p.type === "artifact")));
        if (parts.length > 0) {
          await host.postOutboxMessage({
            channel: meta.channel,
            sourceChannel: lineage.source_channel,
            parts,
            notified,
            isFinal: true,
            lineage,
            runAnswerId,
          });
        }
      }

      await host.recordRunTrace({
        id: traceId,
        sessionId: meta.sessionId,
        taskId: meta.kind === "task" ? meta.taskId : null,
        runId: meta.runId || null,
        triggerSource: meta.triggerSource,
        batchedEventCount: batchedCount,
        stepsCount: assistantSteps,
        durationMs,
        tokensUsed,
        outcome: userFacing || hasQuestion ? "sent" : "silent",
        productionKind: conclusion.kind,
        now,
      });
    },
  });

  return defineExtension({
    name: "shiguang.tasks",
    tools: [
      taskStartTool,
      taskListTool,
      taskGetTool,
      taskUpdateTool,
      taskCancelTool,
      scheduleListTool,
      scheduleGetTool,
      scheduleCreateTool,
      scheduleUpdateTool,
      scheduleRemoveTool,
      sendMessageTool,
      reportResultTool,
    ],
    hooks: [lifecycleHooks],
  });
};
