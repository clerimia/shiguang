import { copyJson } from "@earendil-works/chord/json";
import { defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type {
  Channel,
  ProductionKind,
  Task,
  TaskEffort,
  TaskRun,
  TaskTrigger,
  TriggerKind,
} from "@shiguang/shared";
import { isValidCron } from "../../lib/cron";
import { truncate } from "../../lib/text";
import type { MemoryMomentHost } from "./memory-moment";
import {
  mutateRunBuffer,
  previewRuns,
  readMeta,
  resolveLineageFromInputs,
  textResult,
  VALID_CHANNELS,
  VALID_EFFORTS,
} from "./shared";

export interface ScheduleToolsHost extends Pick<MemoryMomentHost, "readRunInputs"> {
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
}

export const createScheduleTools = (host: ScheduleToolsHost) => {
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

      const patch: Parameters<ScheduleToolsHost["updateSchedule"]>[1] = {};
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

  return [
    scheduleListTool,
    scheduleGetTool,
    scheduleCreateTool,
    scheduleUpdateTool,
    scheduleRemoveTool,
    sendMessageTool,
    reportResultTool,
  ];
};
