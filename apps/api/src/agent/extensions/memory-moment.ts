import { copyJson } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  section,
  ToolTask,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type {
  Bot,
  Channel,
  MemoryFileSummary,
  MemoryWriteOutcome,
  Moment,
  SkillItem,
} from "@shiguang/shared";
import type { MemoryDeleteOutcome } from "../../durable/repos/memory";
import { isProtectedMemory } from "../../durable/repos/memory";
import { safeMemoryPath, truncate } from "../../lib/text";
import { rejectPayload } from "../pi-providers";
import { MEMORY_IMPORT_TOOL_NAMES, TOOL_SETS } from "../profile";
import {
  buildContextPromptSection,
  buildCorePromptSection,
  type ActiveTaskSummary,
} from "../prompts";
import {
  formatTriggerLines,
  mutateRunBuffer,
  readActiveRunInputs,
  readMeta,
  resolveRunKey,
  ShiguangRunBufferDoc,
  textResult,
  type ShiguangUserInputData,
} from "./shared";

/* ------------------------------------------------------------------ */
/* Narrow Host Contract for Memory & Moment Extension                  */
/* ------------------------------------------------------------------ */

export interface MemoryMomentHost {
  now?: () => number;
  readImportImage(key: string): Promise<{ type: string; data: string }>;
  readRunInputs?: (
    conversationId: ConversationId,
    firstEntryId: number | undefined,
    lastEntryId: number | undefined,
  ) => Promise<ShiguangUserInputData[]>;
  getBot(): Promise<Bot>;
  getSystemMemory(sessionId: string): Promise<{
    instructions: string;
    memoryIndex: string;
    profile?: string;
    profileVersion?: number;
    userDisplayName?: string | null;
  }>;
  getActiveTasks(callerChannel?: Channel): Promise<ActiveTaskSummary[]>;
  getUnacknowledgedCompletedTasks(channel: Channel, limit?: number): Promise<ActiveTaskSummary[]>;
  getCapabilitiesSummary(): Promise<{
    enabledSkills: SkillItem[];
    mcpServerNames: string[];
    machineOnline: boolean;
  }>;

  searchMoments(query: string, limit: number): Promise<Moment[]>;
  listMemoryFiles(): Promise<MemoryFileSummary[]>;
  readMemoryFile(
    path: string,
    sessionId: string,
  ): Promise<{ path: string; title: string; content_md: string; version: number } | null>;
  peekMemoryFile(
    path: string,
  ): Promise<{ path: string; title: string; content_md: string; version: number } | null>;
  writeMemoryFile(input: {
    path: string;
    contentMd: string;
    append?: { section: string; text: string };
    title?: string;
    expectedVersion?: number;
    actor: "agent" | "dreaming" | "import";
    sourceRunId: string;
    requireBaselineForExisting?: boolean;
  }): Promise<MemoryWriteOutcome>;
  deleteMemoryFile(input: {
    path: string;
    expectedVersion: number;
    actor: "agent" | "dreaming";
    sourceRunId: string;
  }): Promise<MemoryDeleteOutcome>;
}

export const MEMORY_MOMENT_TOOL_NAMES = [
  "moment_search",
  "memory_list",
  "memory_read",
  "memory_write",
  "memory_delete",
] as const;

const MEMORY_IMPORT_TOOL_SET = new Set<string>(MEMORY_IMPORT_TOOL_NAMES);
const DREAMING_TOOL_SET = new Set<string>(TOOL_SETS.dreaming);

export const formatMoments = (entries: Moment[]): string => {
  if (entries.length === 0) return "没有找到相关记录。";
  return entries
    .map((entry) => {
      const metaParts: string[] = [];
      if (entry.thread_title) metaParts.push(`线索：${entry.thread_title}`);
      if (entry.tags.length > 0) metaParts.push(entry.tags.map((t) => `#${t}`).join(" "));
      const attachParts = entry.attachments.map((a) => {
        if (a.kind === "link") return `[链接] ${a.title || a.domain || a.url || ""}`.trim();
        if (a.kind === "audio") {
          const sec =
            a.duration_ms !== null ? ` ${Math.max(1, Math.round(a.duration_ms / 1000))}s` : "";
          return `[语音${sec}]`;
        }
        if (a.kind === "file") return `[文件] ${a.filename || a.mime_type || ""}`.trim();
        return `[图片]`;
      });
      const header = `- ${entry.happened_at}${metaParts.length > 0 ? `（${metaParts.join(" · ")}）` : ""}`;
      const body = truncate(entry.content, 400);
      const attachLine = attachParts.length > 0 ? `\n  附件：${attachParts.join("；")}` : "";
      return `${header}\n  ${body}${attachLine}`;
    })
    .join("\n");
};

export const attachImportImage = (
  payload: Record<string, unknown>,
  messages: unknown[],
  image: { type: string; data: string },
) => {
  const index = messages.findIndex(
    (item) => item && typeof item === "object" && "role" in item && item.role === "user",
  );
  const user = messages[index] as { content: string } | undefined;
  if (typeof user?.content !== "string") throw new Error("缺少附件消息");
  const block =
    "system" in payload
      ? { type: "image", source: { type: "base64", media_type: image.type, data: image.data } }
      : { type: "image_url", image_url: { url: `data:${image.type};base64,${image.data}` } };
  const attached = [...messages];
  attached[index] = { ...user, content: [{ type: "text", text: user.content }, block] };
  return { ...payload, messages: attached };
};

/* ------------------------------------------------------------------ */
/* Memory & Moment Pi Durable Extension                                */
/* ------------------------------------------------------------------ */

export const createMemoryMomentExtension = (host: MemoryMomentHost): Extension => {
  const momentSearch = defineTool({
    name: "moment_search",
    description: "在拾光时间流中检索一刻及其标签、线索和附件摘要。只读。",
    replay: "safe",
    parameters: obj({
      query: str({ description: "检索关键词" }),
      limit: opt(int({ minimum: 1, maximum: 20, description: "返回条数，默认 8" })),
    }),
    execute: async (args) => {
      const query = args.query.trim();
      if (!query) return textResult("query 不能为空。");
      const entries = await host.searchMoments(query, args.limit ?? 8);
      return textResult(formatMoments(entries));
    },
  });

  const memoryList = defineTool({
    name: "memory_list",
    description: "列出当前所有长期记忆 Markdown 文件的路径与标题。",
    replay: "safe",
    parameters: obj({}),
    execute: async () => {
      const files = await host.listMemoryFiles();
      if (files.length === 0) return textResult("当前没有记忆文件。");
      return textResult(files.map((file) => `- ${file.path} · ${file.title}`).join("\n"));
    },
  });

  const memoryRead = defineTool({
    name: "memory_read",
    description: "读取某个长期记忆 Markdown 文件的全文，包含版本号。",
    replay: "safe",
    parameters: obj({ path: str({ description: "记忆文件路径，如 MEMORY.md" }) }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      const file = await host.readMemoryFile(safe, meta.runId || meta.sessionId);
      if (!file) return textResult(`记忆文件不存在：${args.path}`);
      await mutateRunBuffer(api, context, (buf) => {
        buf.memoryVersions = { ...buf.memoryVersions, [file.path]: file.version };
      });
      return textResult(
        `# ${file.title}（版本 ${file.version}）\n\n${truncate(file.content_md, 14_000)}`,
      );
    },
  });

  const memoryWrite = defineTool({
    name: "memory_write",
    description:
      "主题笔记用 content_md。PROFILE.md 只向 Bot 观察追加，MEMORY.md 只向已有章节追加，均用 append={section,text}，仅记录有来源的事实。先 memory_read 获取版本基线。",
    parameters: obj({
      path: str({ description: "文件路径，如 people/mentor.md" }),
      content_md: opt(str({ description: "完整 Markdown 正文" })),
      append: opt(obj({ section: str(), text: str() })),
      title: opt(str({ description: "可选标题" })),
      expected_version: opt(int({ description: "读到该文件时的版本号" })),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      if (args.append ? args.content_md !== undefined : !args.content_md?.trim()) {
        return textResult("请在正文与追加条目中选择一项。", true);
      }
      if (meta.source === "memory_import" && isProtectedMemory(safe)) {
        return textResult("导入只能整理独立笔记。", true);
      }
      if (
        meta.importPath &&
        (safe === meta.importPath || safe === "SOUL.md" || /^instructions\//i.test(safe))
      ) {
        return textResult("保留原始附件和 SOUL.md，请写入独立笔记。", true);
      }
      if (meta.kind === "dreaming" && (safe === "SOUL.md" || /^instructions\//i.test(safe))) {
        return textResult("夜间 Dreaming 禁止修改 SOUL.md 或 instructions/ 下的文件。", true);
      }

      const runKey = await resolveRunKey(api, context);
      const existingBuf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const readVersion =
        existingBuf && existingBuf.runKey === runKey ? existingBuf.memoryVersions[safe] : undefined;
      const expectedVersion = args.expected_version ?? readVersion;

      if (
        args.append &&
        (!isProtectedMemory(safe) || !readVersion || readVersion !== expectedVersion)
      ) {
        return textResult("请先读取对应的核心记忆版本。", true);
      }

      let outcome: MemoryWriteOutcome;
      try {
        outcome = await host.writeMemoryFile({
          path: safe,
          contentMd: args.content_md ?? "",
          ...(args.append ? { append: args.append } : {}),
          ...(args.title?.trim() ? { title: args.title.trim() } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          actor:
            meta.source === "memory_import"
              ? "import"
              : meta.kind === "dreaming"
                ? "dreaming"
                : "agent",
          sourceRunId: meta.runId || meta.sessionId,
          requireBaselineForExisting: meta.kind === "dreaming" || Boolean(meta.importPath),
        });
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error), true);
      }

      if (outcome.status === "written") {
        await mutateRunBuffer(api, context, (buf) => {
          buf.memoryVersions = { ...buf.memoryVersions, [outcome.path]: outcome.version };
          if (!buf.modifiedMemoryPaths.includes(outcome.path)) {
            buf.modifiedMemoryPaths = [...buf.modifiedMemoryPaths, outcome.path];
          }
          if (meta.kind !== "dreaming") {
            let merged = false;
            const nextParts = buf.parts.map((item) => {
              if (
                !merged &&
                typeof item === "object" &&
                item !== null &&
                !Array.isArray(item) &&
                item.type === "memory_update" &&
                Array.isArray(item.paths)
              ) {
                merged = true;
                const currentPaths = item.paths.filter((p): p is string => typeof p === "string");
                const nextPaths = currentPaths.includes(outcome.path)
                  ? currentPaths
                  : [...currentPaths, outcome.path];
                return copyJson({ type: "memory_update", paths: nextPaths });
              }
              return item;
            });
            buf.parts = merged
              ? nextParts
              : [...nextParts, copyJson({ type: "memory_update", paths: [outcome.path] })];
          }
        });
        return textResult(`已写入记忆文件 ${outcome.path}（版本 ${outcome.version}）。`);
      }

      if (outcome.status === "unchanged") {
        return textResult(`记忆文件 ${outcome.path} 内容未发生变化，未重复写入。`);
      }

      const current = await host.peekMemoryFile(outcome.path);
      return textResult(
        [
          `写入被拒绝：${
            outcome.expected_version === null
              ? "你在本次运行里还没有读过这个文件。"
              : `你依据的版本是 ${outcome.expected_version}，当前已是版本 ${outcome.version}。`
          }`,
          current ? `当前内容：\n${truncate(current.content_md, 4000)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  });

  const memoryDelete = defineTool({
    name: "memory_delete",
    description: "删除已过时或被合并的长期记忆 Markdown 文件（禁止删除核心文件）。",
    parameters: obj({
      path: str(),
      expected_version: opt(int()),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      if (isProtectedMemory(safe) || safe.startsWith("instructions/")) {
        return textResult(`核心或准则记忆文件禁止删除：${safe}`, true);
      }
      const runKey = await resolveRunKey(api, context);
      const existingBuf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const readVersion =
        existingBuf && existingBuf.runKey === runKey ? existingBuf.memoryVersions[safe] : undefined;
      const expectedVersion = args.expected_version ?? readVersion;
      if (expectedVersion === undefined) {
        if (!(await host.peekMemoryFile(safe))) return textResult(`记忆文件不存在：${safe}`);
        return textResult(`删除被拒绝：请先 memory_read 读取 ${safe} 后再删除。`, true);
      }
      let outcome: MemoryDeleteOutcome;
      try {
        outcome = await host.deleteMemoryFile({
          path: safe,
          expectedVersion,
          actor: meta.kind === "dreaming" ? "dreaming" : "agent",
          sourceRunId: meta.runId || meta.sessionId,
        });
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error), true);
      }
      if (outcome.status === "deleted") return textResult(`已删除记忆文件 ${outcome.path}。`);
      if (outcome.status === "missing") return textResult(`记忆文件不存在：${outcome.path}`);
      return textResult(
        `删除被拒绝：依据版本 ${outcome.expected_version}，当前版本 ${outcome.version}。`,
        true,
      );
    },
  });

  /* ---------------------------------------------------------------- */
  /* Prompt Sections                                                   */
  /* ---------------------------------------------------------------- */

  const coreSection = section(
    "shiguang_core",
    async (input, context) => {
      const meta = await readMeta(
        { snapshot: input.read.snapshot.bind(input.read), conversationId: input.conversationId },
        context,
      );
      const [bot, { instructions, userDisplayName }] = await Promise.all([
        host.getBot(),
        host.getSystemMemory(meta.runId || meta.sessionId),
      ]);
      return buildCorePromptSection({
        bot,
        instructions,
        userDisplayName,
        session: {
          id: meta.sessionId,
          kind: meta.kind,
          title: meta.title,
          status: "running",
          source: meta.source,
        },
      });
    },
    { tag: false },
  );

  const contextSection = section(
    "shiguang_context",
    async (input, context) => {
      const meta = await readMeta(
        { snapshot: input.read.snapshot.bind(input.read), conversationId: input.conversationId },
        context,
      );
      const [
        { memoryIndex, profile, profileVersion },
        activeTasks,
        recentCompletedTasks,
        caps,
        live,
      ] = await Promise.all([
        host.getSystemMemory(meta.runId || meta.sessionId),
        host.getActiveTasks(meta.targetChannel),
        meta.kind === "channel_root"
          ? host.getUnacknowledgedCompletedTasks(meta.targetChannel, 8)
          : Promise.resolve([]),
        host.getCapabilitiesSummary(),
        input.read.snapshot(LiveDoc, input.conversationId, context),
      ]);
      const runInputs =
        host.readRunInputs && live?.run?.first !== undefined
          ? await host.readRunInputs(input.conversationId, live.run.first, undefined)
          : [];
      const formattedTriggers = formatTriggerLines(runInputs);
      return buildContextPromptSection({
        memoryIndex,
        profile,
        profileVersion,
        activeTasks,
        recentCompletedTasks,
        enabledSkills: caps.enabledSkills,
        mcpServerNames: caps.mcpServerNames,
        machineOnline: caps.machineOnline,
        session: {
          id: meta.sessionId,
          kind: meta.kind,
          title: meta.title,
          status: "running",
          source: meta.source,
        },
        triggerLines:
          formattedTriggers.length > 0 ? formattedTriggers : [`- 运行触发：${meta.triggerSource}`],
        now: host.now?.() ?? Date.now(),
        timezone: meta.timezone,
      });
    },
    { tag: false },
  );

  /* ---------------------------------------------------------------- */
  /* Import & Dreaming Permission Gates + Import Image Attachment      */
  /* ---------------------------------------------------------------- */

  const memoryMomentToolHooks = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const meta = await readMeta(api, context);
      if (meta.source === "memory_import" && !MEMORY_IMPORT_TOOL_SET.has(call.name)) {
        return { block: "导入整理任务仅允许记忆读取、列举、受限写入和结果回报" };
      }
      if (meta.kind === "dreaming" && !DREAMING_TOOL_SET.has(call.name)) {
        return { block: "Dreaming 会话禁止调用设备、私密资料或外部 MCP 等越权工具" };
      }
      return undefined;
    },
  });

  const memoryMomentGenerationHooks = hook(GenerationTask, {
    beforeProviderRequest: async ({ payload }, api, context) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
      const record = payload as Record<string, unknown>;
      if ("shiguangBlocked" in record) return undefined;
      const meta = await readMeta(api, context);
      if (typeof meta.importPath !== "string") return undefined;

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const { inputs } = await readActiveRunInputs(api, live?.run?.first, undefined, context);
      const importing = inputs.some((item) => item.trigger_source === "memory_import");
      if (importing && !Array.isArray(record.messages)) {
        return {
          payload: {
            ...record,
            importPath: meta.importPath,
            image: Boolean(meta.importImageKey),
          },
        };
      }
      if (importing && typeof meta.importImageKey === "string" && Array.isArray(record.messages)) {
        try {
          const image = await host.readImportImage(meta.importImageKey);
          return { payload: attachImportImage(record, record.messages, image) };
        } catch (error) {
          return rejectPayload(error);
        }
      }
      return undefined;
    },
  });

  return defineExtension({
    name: "shiguang.memory_moment",
    tools: [momentSearch, memoryList, memoryRead, memoryWrite, memoryDelete],
    sections: [coreSection, contextSection],
    hooks: [memoryMomentToolHooks, memoryMomentGenerationHooks],
  });
};
