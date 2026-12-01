import type { AgentPort, ToolCall, ToolDefinition } from "./types";
import { truncate } from "../lib/text";

export const AGENT_TOOLS: ToolDefinition[] = [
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
    description: "读取某个长期记忆 Markdown 文件的全文。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "记忆文件路径，如 MEMORY.md" } },
      required: ["path"],
    },
  },
  {
    name: "memory_write",
    description:
      "创建或覆盖写入一个长期记忆 Markdown 文件。只写长期有效的信息，不要抄流水账。写入后用户会在对话里看到「记忆已更新」。如果这个文件你还没读过，先 memory_read 再写，否则可能覆盖用户刚做的修改。",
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
      "把一个多步、耗时的任务拆到独立后台线程并发推进，主对话不会被阻塞。会向当前对话投放一张任务传送卡。",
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
    description: "额外向当前对话投递一条 Markdown 消息卡片（不要用它替代普通回复）。",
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
    name: "stay_silent",
    description: "判断无需打扰用户时调用，安静结束本次运行。定时唤醒优先考虑此终态。",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string", description: "安静结束的原因，写入审计日志" } },
    },
  },
];

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback: number): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export interface ToolExecution {
  content: string;
  terminal?: "silent" | "deferred";
  memoryPaths?: string[];
}

interface ToolContext {
  port: AgentPort;
  sessionId: string;
  targetChannel: string;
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
            memoryPaths: [outcome.path],
          };
        }
        if (outcome.status === "unchanged") {
          return {
            content: `记忆文件 ${outcome.path} 内容未发生变化，未重复写入。`,
            memoryPaths: [outcome.path],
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
        return { content: `已创建后台任务 ${task.id}（${task.title}），会并发推进。` };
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
        port.postOutbox({
          targetChannel: context.targetChannel,
          renderType: "text_bubble",
          payload: { markdown },
        });
        return { content: "消息已投递。" };
      }
      case "send_email": {
        const to = asString(call.arguments.to).trim();
        const subject = asString(call.arguments.subject).trim();
        const body = asString(call.arguments.body);
        if (!to || !subject || !body) return { content: "收件人、主题与正文都不能为空。" };
        const expiresAt = Date.now() + 48 * 60 * 60 * 1000;
        const { approvalId } = port.createApproval({
          sessionId: context.sessionId,
          toolCallId: call.id,
          toolName: "send_email",
          params: { to, subject, body },
          editableFields: [
            { key: "to", label: "收件人", type: "text", value: to },
            { key: "subject", label: "主题", type: "text", value: subject },
            { key: "body", label: "正文", type: "textarea", value: body },
          ],
          expiresAt,
        });
        port.postOutbox({
          targetChannel: context.targetChannel,
          renderType: "defer_approval_form",
          payload: {
            approval_id: approvalId,
            workflow_id: null,
            tool_name: "send_email",
            status: "pending",
            expires_at: new Date(expiresAt).toISOString(),
            editable_fields: [
              { key: "to", label: "收件人", type: "text", value: to },
              { key: "subject", label: "主题", type: "text", value: subject },
              { key: "body", label: "正文", type: "textarea", value: body },
            ],
          },
        });
        return {
          content: "邮件已进入挂起审批，等待用户在表单中确认或微调。",
          terminal: "deferred",
        };
      }
      case "stay_silent": {
        return {
          content: `保持静默：${asString(call.arguments.reason, "无需打扰用户")}`,
          terminal: "silent",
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
