import type { MessagePart, TaskStatus } from "@shiguang/shared";
import { truncate } from "../lib/text";
import { isValidCron, nextRunAt } from "../lib/cron";
import type { AgentPort, RunConclusionPayload, ToolCall, ToolDefinition } from "./types";

export const ALL_TOOLS: ToolDefinition[] = [
  {
    name: "corridor_search",
    description:
      "在用户的时光回廊中做全文检索，返回命中的根记录及回复摘要。用于回忆用户记录过的事实。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 8" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_list",
    description: "列出当前所有长期记忆 Markdown 文件的路径与标题。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "memory_read",
    description: "读取某个长期记忆 Markdown 文件的全文。返回内容里带版本号，写入时要带上它。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "记忆文件路径，如 MEMORY.md" } },
      required: ["path"],
    },
  },
  {
    name: "memory_write",
    description:
      "创建或覆盖写入一个长期记忆 Markdown 文件。只写长期有效的信息，不要抄流水账。写入前必须先 memory_read：如果你没读过这个文件，而它最近被用户改过，写入会被拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径，如 people/mentor.md" },
        content_md: { type: "string", description: "完整 Markdown 正文" },
        title: { type: "string", description: "可选标题" },
        expected_version: {
          type: "integer",
          description: "你读到该文件时的版本号（memory_read 会给出）。可选，但填上更安全。",
        },
      },
      required: ["path", "content_md"],
    },
  },
  {
    name: "set_follow_up",
    description:
      "设置一个一次性的跟进闹钟。到期后你会被唤醒，先核查用户是否已完成，再决定是否提醒。",
    inputSchema: {
      type: "object",
      properties: {
        due_at: { type: "string", description: "ISO-8601 到期时间" },
        note: { type: "string", description: "跟进什么，以及需要核查什么" },
      },
      required: ["due_at", "note"],
    },
  },
  {
    name: "create_task",
    description:
      "把一个多步、耗时的任务拆到独立后台线程并发推进，主对话不会被阻塞。任务卡会和你的回复出现在同一条消息里。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "简短任务标题" },
        prompt: { type: "string", description: "完整任务指令与上下文" },
      },
      required: ["title", "prompt"],
    },
  },
  {
    name: "create_routine",
    description:
      "安排一个周期任务。先不带 confirm 调用来预览频率与触发时间，向用户复述并等确认；用户确认后再带 confirm=true 调用一次真正创建。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "任务名称" },
        instruction: { type: "string", description: "每次醒来要做什么" },
        times: {
          type: "array",
          items: { type: "string" },
          description: "每天的触发时刻，24 小时制 HH:mm，例如 ['08:13','21:13']",
        },
        cron_expr: {
          type: "string",
          description: "无法用固定时刻表达时使用的 cron 表达式，与 times 二选一",
        },
        timezone: { type: "string", description: "时区，默认 Asia/Shanghai" },
        once: { type: "boolean", description: "是否只跑一次" },
        confirm: { type: "boolean", description: "用户确认后才传 true" },
      },
      required: ["title", "instruction"],
    },
  },
  {
    name: "list_tasks",
    description:
      "查询你交代过的所有事情，包括已完成的。返回标题、状态与结论摘要，用来回答「刚才那个任务怎么样了」。",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["running", "waiting_approval", "done", "failed", "cancelled"],
          description: "按状态过滤，可选",
        },
        source: {
          type: "string",
          enum: ["user_request", "agent_delegation", "routine_schedule", "follow_up_timer"],
          description: "按来源过滤，可选",
        },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数，默认 8" },
      },
    },
  },
  {
    name: "web_search",
    description: "联网搜索公开信息，返回标题、链接与摘要。需要配置 Tavily。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "读取一个网页的正文纯文本（只读，Tier 0）。",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "http/https URL" } },
      required: ["url"],
    },
  },
  {
    name: "send_message",
    description:
      "在本次产出里追加一段说明文字。它会和最终回复出现在同一条消息里，不要用它另起一条消息。",
    inputSchema: {
      type: "object",
      properties: { markdown: { type: "string" } },
      required: ["markdown"],
    },
  },
  {
    name: "send_email",
    description:
      "发送真实邮件（Tier 2）。调用后系统会挂起任务并向用户推送可编辑审批卡；用户批准后才真正发送。",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "收件人邮箱" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
  },
  {
    name: "report_result",
    description:
      "结束本轮运行并交付结论。summary 是结论摘要，必填，会进任务详情与审计。user_facing_message 是要展示给用户看的话：填了才回注主对话，不填就安静入库，由你自己判断值不值得打扰。",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["success", "partial", "degraded", "failed"],
          description: "产出质量",
        },
        summary: { type: "string", description: "结论摘要" },
        user_facing_message: { type: "string", description: "给用户看的话，可选" },
        question: {
          type: "object",
          properties: {
            text: { type: "string", description: "需要用户回答的问题" },
            options: { type: "array", items: { type: "string" }, description: "可选答案" },
          },
          required: ["text"],
          description: "需要用户回答时填写，可选",
        },
      },
      required: ["kind", "summary"],
    },
  },
];

export const toolsFor = (names: string[]): ToolDefinition[] =>
  ALL_TOOLS.filter((tool) => names.includes(tool.name));

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback: number): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export interface ToolExecution {
  content: string;
  terminal?: "deferred" | "reported";
  parts?: MessagePart[];
  conclusion?: RunConclusionPayload;
}

interface ToolContext {
  port: AgentPort;
  sessionId: string;
  timezone: string;
  sourceThreadIds: string[];
}

const formatAtoms = (atoms: ReturnType<AgentPort["searchCorridor"]>): string => {
  if (atoms.length === 0) return "没有找到相关记录。";
  return atoms
    .map(
      (atom) =>
        `- ${atom.created_at}${atom.reply_count ? `（${atom.reply_count} 条回复）` : ""}\n  ${truncate(atom.content, 400)}`,
    )
    .join("\n");
};

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const cronForTime = (time: string): string => {
  const match = TIME_PATTERN.exec(time);
  const hour = match?.[1] ?? "0";
  const minute = match?.[2] ?? "0";
  return `${Number(minute)} ${Number(hour)} * * *`;
};

const scheduleLabel = (times: string[], cronExpr: string | undefined): string => {
  if (times.length > 0) return `每天 ${times.join("、")}`;
  return cronExpr ?? "未指定";
};

const previewRuns = (crons: string[], timezone: string): string[] => {
  const from = new Date();
  const runs: string[] = [];
  for (const expression of crons) {
    const next = nextRunAt(expression, from, timezone);
    if (next) runs.push(new Date(next).toISOString());
  }
  return runs.sort().slice(0, 3);
};

export const executeTool = async (call: ToolCall, context: ToolContext): Promise<ToolExecution> => {
  const { port } = context;
  try {
    switch (call.name) {
      case "corridor_search": {
        const query = asString(call.arguments.query).trim();
        if (!query) return { content: "query 不能为空。" };
        const atoms = port.searchCorridor(query, asNumber(call.arguments.limit, 8));
        return { content: formatAtoms(atoms) };
      }
      case "memory_list": {
        const files = port.listMemoryFiles();
        if (files.length === 0) return { content: "当前没有记忆文件。" };
        return { content: files.map((file) => `- ${file.path} · ${file.title}`).join("\n") };
      }
      case "memory_read": {
        const path = asString(call.arguments.path);
        const file = port.readMemoryFile(path);
        if (!file) return { content: `记忆文件不存在：${path}` };
        return {
          content: `# ${file.title}（版本 ${file.version}）\n\n${truncate(file.content_md, 14_000)}`,
        };
      }
      case "memory_write": {
        const path = asString(call.arguments.path);
        const content = asString(call.arguments.content_md);
        if (!path || !content.trim()) return { content: "path 与 content_md 都不能为空。" };
        const title = asString(call.arguments.title) || undefined;
        const explicit = call.arguments.expected_version;
        const expectedVersion = typeof explicit === "number" ? explicit : undefined;
        const outcome = port.writeMemoryFile(path, content, title, expectedVersion);
        if (outcome.status === "written") {
          return {
            content: `已写入记忆文件 ${outcome.path}（版本 ${outcome.version}）。`,
            parts: [{ type: "memory_update", paths: [outcome.path] }],
          };
        }
        if (outcome.status === "unchanged") {
          return {
            content: `记忆文件 ${outcome.path} 内容未发生变化，未重复写入。`,
            parts: [{ type: "memory_update", paths: [outcome.path] }],
          };
        }
        const current = port.readMemoryFile(outcome.path);
        const reason =
          outcome.expected_version === null
            ? "你在本次运行里还没有读过这个文件，而它最近一次修改来自用户。"
            : `你依据的版本是 ${outcome.expected_version}，文件当前已经是版本 ${outcome.version}。`;
        return {
          content: [
            `写入被拒绝：${reason}`,
            current
              ? `当前内容如下，请基于它合并后再写：\n${truncate(current.content_md, 4000)}`
              : "",
            "请先 memory_read 重新读取，再调用 memory_write。",
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }
      case "set_follow_up": {
        const dueAt = Date.parse(asString(call.arguments.due_at));
        const note = asString(call.arguments.note).trim();
        if (Number.isNaN(dueAt)) return { content: "due_at 必须是合法的 ISO-8601 时间。" };
        if (!note) return { content: "note 不能为空。" };
        if (dueAt < Date.now()) return { content: "due_at 不能早于当前时间。" };
        port.setFollowUp(dueAt, note);
        return { content: `已设定跟进闹钟：${new Date(dueAt).toISOString()} · ${note}` };
      }
      case "create_task": {
        const title = asString(call.arguments.title).trim();
        const prompt = asString(call.arguments.prompt).trim();
        if (!title || !prompt) return { content: "title 与 prompt 都不能为空。" };
        const task = port.createTask({ title, prompt, sourceSessionId: context.sessionId });
        void port.spawnTask(task.id);
        return {
          content: `已创建后台任务 ${task.id}（${task.title}），会并发推进。`,
          parts: [
            {
              type: "task_status",
              task_id: task.id,
              title: task.title,
              status: task.status,
              summary: task.summary,
            },
          ],
        };
      }
      case "create_routine": {
        const title = asString(call.arguments.title).trim();
        const instruction = asString(call.arguments.instruction).trim();
        if (!title || !instruction) return { content: "title 与 instruction 都不能为空。" };
        const times = Array.isArray(call.arguments.times)
          ? call.arguments.times.map((item) => asString(item).trim()).filter(Boolean)
          : [];
        const cronExpr = asString(call.arguments.cron_expr).trim() || undefined;
        if (times.length === 0 && !cronExpr) {
          return { content: "请给出触发时刻：times 形如 ['08:13']，或直接给 cron_expr。" };
        }
        const badTime = times.find((time) => !TIME_PATTERN.test(time));
        if (badTime) {
          return { content: `时刻格式不对：${badTime}。请用 24 小时制 HH:mm，例如 ['08:13']。` };
        }
        if (cronExpr && !isValidCron(cronExpr)) {
          return {
            content: `cron 表达式无效：${cronExpr}。请改用 times 或一个合法的 cron 表达式。`,
          };
        }
        const crons = times.length > 0 ? times.map(cronForTime) : [cronExpr!];
        const timezone = asString(call.arguments.timezone).trim() || context.timezone;
        const once = call.arguments.once === true;
        const label = scheduleLabel(times, cronExpr);
        const runs = previewRuns(crons, timezone);
        if (call.arguments.confirm !== true) {
          return {
            content: [
              `待确认的周期安排：${label}（${timezone}）`,
              `接下来会运行：${runs.join("、")}`,
              "请向用户复述这个安排并等待确认；用户确认后带 confirm=true 再调用一次。",
            ].join("\n"),
          };
        }
        const created = port.createRoutine({
          title,
          instruction,
          times,
          ...(cronExpr ? { cronExpr } : {}),
          timezone,
          once,
        });
        return {
          content: `已创建周期任务「${created.routine.title}」，${created.scheduleLabel}（${created.routine.timezone}）。`,
        };
      }
      case "list_tasks": {
        const status = asString(call.arguments.status) as TaskStatus | undefined;
        const source = asString(call.arguments.source) as
          "user_request" | "agent_delegation" | "routine_schedule" | "follow_up_timer" | undefined;
        const tasks = port.listTasks({
          ...(status ? { status } : {}),
          ...(source ? { source } : {}),
        });
        if (tasks.length === 0) return { content: "没有符合条件的事情。" };
        return {
          content: tasks
            .map((task) => `- [${task.status}] ${task.title}（${task.id}）：${task.summary}`)
            .join("\n"),
        };
      }
      case "web_search": {
        const query = asString(call.arguments.query).trim();
        if (!query) return { content: "query 不能为空。" };
        return { content: truncate(await port.searchWeb(query), 8_000) };
      }
      case "web_fetch": {
        const url = asString(call.arguments.url).trim();
        return { content: truncate(await port.fetchPage(url), 12_000) };
      }
      case "send_message": {
        const markdown = asString(call.arguments.markdown).trim();
        if (!markdown) return { content: "markdown 不能为空。" };
        return {
          content: "已并入本次产出。",
          parts: [
            {
              type: "text",
              text: markdown,
              ...(context.sourceThreadIds.length > 0
                ? { source_thread_ids: context.sourceThreadIds }
                : {}),
            },
          ],
        };
      }
      case "send_email": {
        const to = asString(call.arguments.to).trim();
        const subject = asString(call.arguments.subject).trim();
        const body = asString(call.arguments.body);
        if (!to || !subject || !body) return { content: "收件人、主题与正文都不能为空。" };
        const expiresAt = Date.now() + 48 * 60 * 60 * 1000;
        const editableFields = [
          { key: "to", label: "收件人", type: "text" as const, value: to },
          { key: "subject", label: "主题", type: "text" as const, value: subject },
          { key: "body", label: "正文", type: "textarea" as const, value: body },
        ];
        const { approvalId } = port.createApproval({
          sessionId: context.sessionId,
          toolCallId: call.id,
          toolName: "send_email",
          params: { to, subject, body },
          editableFields,
          expiresAt,
        });
        return {
          content: "邮件已进入挂起审批，等待用户在表单中确认或微调。",
          terminal: "deferred",
          parts: [
            {
              type: "approval_request",
              approval_id: approvalId,
              workflow_id: null,
              tool_name: "send_email",
              status: "pending",
              expires_at: new Date(expiresAt).toISOString(),
              editable_fields: editableFields,
            },
          ],
        };
      }
      case "report_result": {
        const kind = asString(call.arguments.kind) as RunConclusionPayload["kind"];
        if (!["success", "partial", "degraded", "failed"].includes(kind)) {
          return { content: "kind 只能是 success、partial、degraded 或 failed。" };
        }
        const summary = asString(call.arguments.summary).trim();
        if (!summary) return { content: "summary 不能为空，它是结论摘要。" };
        const userFacing = asString(call.arguments.user_facing_message).trim();
        const question = call.arguments.question as
          { text?: unknown; options?: unknown } | undefined;
        const questionText = question ? asString(question.text).trim() : "";
        const questionOptions = Array.isArray(question?.options)
          ? question.options.map((item) => asString(item)).filter(Boolean)
          : [];
        const parts: MessagePart[] = [];
        if (questionText) {
          parts.push({
            type: "question",
            text: questionText,
            ...(questionOptions.length > 0 ? { options: questionOptions } : {}),
          });
        }
        return {
          content: "结论已记录。",
          terminal: "reported",
          parts,
          conclusion: {
            kind,
            summary,
            ...(userFacing ? { user_facing_message: userFacing } : {}),
          },
        };
      }
      default:
        return { content: `未知工具：${call.name}` };
    }
  } catch (error) {
    return {
      content: `工具 ${call.name} 执行失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
};
