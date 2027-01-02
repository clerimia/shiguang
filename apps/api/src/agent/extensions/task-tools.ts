import { copyJson } from "@earendil-works/chord/json";
import { defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import type {
  ArtifactRef,
  Channel,
  Task,
  TaskDetail,
  TaskEffort,
  TaskRunStatus,
  TaskSource,
  TaskStatus,
  TaskUpdateStrategy,
} from "@shiguang/shared";
import { truncate } from "../../lib/text";
import type { MemoryMomentHost } from "./memory-moment";
import {
  inputRefsSchema,
  mutateRunBuffer,
  priorArtifactRefs,
  readMeta,
  resolveLineageFromInputs,
  textResult,
  VALID_EFFORTS,
} from "./shared";

export interface TaskToolsHost extends Pick<MemoryMomentHost, "readRunInputs"> {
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
}

export const createTaskTools = (host: TaskToolsHost) => {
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

  return [taskStartTool, taskListTool, taskGetTool, taskUpdateTool, taskCancelTool];
};
