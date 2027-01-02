import { copyJson } from "@earendil-works/chord/json";
import {
  CompactionTask,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ArtifactDetail, ArtifactSummary, ArtifactType, ToolSet } from "@shiguang/shared";
import { artifactTypeSchema, publishArtifactInputSchema } from "@shiguang/shared";
import type { ModelGuard } from "../durable/model-guard";
import { MEMORY_INDEX_PATH } from "../domains/memory";
import { truncate } from "../lib/text";
import {
  CAPABILITIES_TOOL_NAMES,
  createCapabilitiesExtension,
  type CapabilitiesHost,
} from "./extensions/capabilities";
import { createMachineExtension, type MachineHost } from "./extensions/machine";
import {
  attachImportImage,
  createMemoryMomentExtension,
  MEMORY_MOMENT_TOOL_NAMES,
  type MemoryMomentHost,
} from "./extensions/memory-moment";
import {
  AnchorEntry,
  ApprovalSignal,
  artifactVersion,
  CHANNEL_ROOT_MAX_ARTIFACT_TEXT,
  mutateRunBuffer,
  readMeta,
  refKey,
  ShiguangRunBufferDoc,
  ShiguangSessionMetaDoc,
  TaskCallbackEntry,
  textResult,
  UserInputEntry,
  type BufferedConclusion,
  type ShiguangRunBuffer,
  type ShiguangSessionMeta,
  type ShiguangTaskCallbackData,
  type ShiguangUserInputData,
} from "./extensions/shared";
import { createTaskExtension, TASK_TOOL_NAMES, type TaskExtensionHost } from "./extensions/tasks";
import { taskMachine } from "./machine-target";
import { rejectPayload } from "./pi-providers";
import { COST_BUDGETS, MACHINE_TOOL_NAMES, TOOL_SETS } from "./profile";

export {
  AnchorEntry,
  ApprovalSignal,
  attachImportImage,
  createMemoryMomentExtension,
  MEMORY_MOMENT_TOOL_NAMES,
  ShiguangRunBufferDoc,
  ShiguangSessionMetaDoc,
  TaskCallbackEntry,
  UserInputEntry,
  type BufferedConclusion,
  type MemoryMomentHost,
  type ShiguangRunBuffer,
  type ShiguangSessionMeta,
  type ShiguangTaskCallbackData,
  type ShiguangUserInputData,
};

export { BrowserHandoffSignal } from "./extensions/machine";

/* ------------------------------------------------------------------ */
/* Host Adapter Contract (zero Cloudflare dependency)                  */
/* ------------------------------------------------------------------ */

export interface ShiguangHost
  extends MemoryMomentHost, TaskExtensionHost, CapabilitiesHost, MachineHost {
  guard: Pick<ModelGuard, "check" | "observe" | "text">;

  /* Artifacts */
  publishArtifact(input: {
    artifactId?: string;
    baseVersion?: number;
    expectedCurrentVersion?: number;
    title: string;
    type: ArtifactType;
    mimeType?: string;
    language?: string | null;
    summary?: string;
    contentText?: string;
    sourceMachineId?: string;
    sourceMachinePath?: string;
    changeNote?: string;
    authorizedMachineId?: string | null;
    taskId?: string | null;
    runId?: string | null;
  }): Promise<{ artifact: ArtifactSummary; isNew: boolean }>;
  listArtifacts(filter: {
    type?: ArtifactType;
    taskId?: string;
    q?: string;
    limit?: number;
  }): Promise<ArtifactSummary[]>;
  readArtifact(id: string, version: number): Promise<ArtifactDetail | null>;
}

/* ------------------------------------------------------------------ */
/* Remaining Domain Slices (Artifacts, Runtime)                        */
/* ------------------------------------------------------------------ */

const createRemainingShiguangExtension = (host: ShiguangHost): Extension => {
  /* ---------------------------------------------------------------- */
  /* Artifacts (explicit atomic delivery)                              */
  /* ---------------------------------------------------------------- */

  const publishArtifactTool = defineTool({
    name: "publish_artifact",
    description:
      "显式发布私有交付。正文与设备路径二选一。修订时必须同时传 artifact_id、创作基线 base_version 和开始修改时看到的 expected_current_version。遇到冲突先核对，禁止自动重试。",
    parameters: obj({
      artifact_id: opt(str({ description: "修订已有交付时传入其 ID" })),
      base_version: opt(artifactVersion),
      expected_current_version: opt(artifactVersion),
      title: str({ description: "产出物标题" }),
      type: oneOf(artifactTypeSchema.options),
      mime_type: opt(str()),
      language: opt(str()),
      summary: opt(str({ description: "一句话产出摘要" })),
      content_text: opt(
        str({ description: "文本/代码/JSON 正文（与 source_machine_path 二选一）" }),
      ),
      source_machine_id: opt(str({ description: "来源设备 ID，省略时仅使用本次任务的专属电脑" })),
      source_machine_path: opt(str({ description: "个人 VPS 工作区相对路径，拉取其内容并发布" })),
      change_note: opt(str({ description: "版本变更说明" })),
    }),
    execute: async (raw, api, context) => {
      const parsed = publishArtifactInputSchema.safeParse(raw);
      if (!parsed.success)
        return textResult(parsed.error.issues[0]?.message ?? "交付参数无效", true);
      const args = parsed.data;
      const { type } = args;
      const meta = await readMeta(api, context);
      if (meta.kind === "channel_root") {
        if (args.source_machine_path?.trim()) {
          return textResult(
            "主对话不直接从 VPS 拉取产出物；请调用 task_start 创建后台任务，由后台工作台读取设备文件并发布。",
            true,
          );
        }
        if ((args.content_text?.length ?? 0) > CHANNEL_ROOT_MAX_ARTIFACT_TEXT) {
          return textResult(
            `主对话仅用于轻量文本交付（≤${CHANNEL_ROOT_MAX_ARTIFACT_TEXT} 字）；长文档请调用 task_start 交由后台任务编写并发布。`,
            true,
          );
        }
      }
      if (args.artifact_id && args.base_version !== undefined) {
        // 任务引用固定创作基线，当前版本只用于检测并发修改。
        if (meta.kind === "task") {
          const bases = meta.sourceArtifactRefs.filter(
            (ref) => ref.artifact_id === args.artifact_id,
          );
          if (bases.length > 0 && !bases.some((ref) => ref.version === args.base_version)) {
            return textResult("发布交付冲突：基线必须匹配本次任务引用的交付版本。", true);
          }
        }
        const observed = meta.observedArtifactHeads?.[args.artifact_id];
        if (typeof observed === "number" && observed !== args.expected_current_version) {
          return textResult(
            `发布交付冲突：本次运行看到的当前版本为 v${observed}，请重新核对，禁止自动重试。`,
            true,
          );
        }
        const base = await host.readArtifact(args.artifact_id, args.base_version);
        if (
          !base ||
          base.current_revision.artifact_id !== args.artifact_id ||
          base.current_revision.version !== args.base_version
        ) {
          return textResult("交付基线不存在。", true);
        }
        if (base.artifact.current_version !== args.expected_current_version) {
          return textResult(
            `交付已更新，当前为 v${base.artifact.current_version}，请重新核对版本。`,
            true,
          );
        }
      }
      const source =
        args.source_machine_path?.trim() && args.content_text === undefined
          ? taskMachine(
              await host.machineNodes(),
              meta.homeId,
              args.source_machine_id,
              "read_artifact_bytes",
              meta.machineRole,
            )
          : null;
      const { artifact, isNew } = await host.publishArtifact({
        ...(args.artifact_id
          ? {
              artifactId: args.artifact_id,
              baseVersion: args.base_version,
              expectedCurrentVersion: args.expected_current_version,
            }
          : {}),
        title: args.title.trim(),
        type,
        ...(args.mime_type?.trim() ? { mimeType: args.mime_type.trim() } : {}),
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(args.summary?.trim() ? { summary: args.summary.trim() } : {}),
        ...(args.content_text !== undefined ? { contentText: args.content_text } : {}),
        ...(source && args.source_machine_path
          ? { sourceMachineId: source.id, sourceMachinePath: args.source_machine_path.trim() }
          : {}),
        ...(args.change_note?.trim() ? { changeNote: args.change_note.trim() } : {}),
        authorizedMachineId: meta.kind === "task" ? meta.homeId : null,
        taskId: meta.kind === "task" ? meta.taskId : null,
        runId: meta.runId || null,
      });

      const ref = { artifact_id: artifact.id, version: artifact.current_version };
      await mutateRunBuffer(api, context, (buf) => {
        if (!buf.publishedArtifactRefs.some((item) => refKey(item) === refKey(ref))) {
          buf.publishedArtifactRefs = [...buf.publishedArtifactRefs, ref];
        }
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "artifact",
            ...ref,
            title: artifact.title,
            artifact_type: artifact.type,
            summary: artifact.summary,
            mime_type: artifact.mime_type,
            size_bytes: artifact.size_bytes,
            task_id: artifact.task_id,
          }),
        ];
      });
      return textResult(
        `已${isNew ? "发布" : "更新"}产出物「${artifact.title}」（id=${artifact.id}, v${artifact.current_version}）。`,
      );
    },
  });

  const listArtifactsTool = defineTool({
    name: "list_artifacts",
    description: "列出已发布的产出物（Artifacts）。",
    replay: "safe",
    parameters: obj({
      type: opt(oneOf(artifactTypeSchema.options)),
      q: opt(str({ description: "按标题或摘要检索" })),
      limit: opt(int({ minimum: 1, maximum: 50 })),
    }),
    execute: async (args) => {
      const items = await host.listArtifacts({
        ...(args.type ? { type: args.type } : {}),
        ...(args.q ? { q: args.q } : {}),
        limit: args.limit ?? 15,
      });
      if (items.length === 0) return textResult("当前没有匹配的产出物。");
      return textResult(
        items
          .map(
            (a) =>
              `- [${a.type}] ${a.title}（id=${a.id}, v${a.current_version}）${a.summary ? `：${a.summary}` : ""}`,
          )
          .join("\n"),
      );
    },
  });

  const readArtifactTool = defineTool({
    name: "read_artifact",
    description: "按交付 ID 和版本读取快照。可传 expected_sha256 核对内容。",
    replay: "safe",
    parameters: obj({
      artifact_id: str(),
      version: artifactVersion,
      expected_sha256: opt(str()),
    }),
    execute: async (args) => {
      const id = args.artifact_id.trim();
      if (!id || !Number.isSafeInteger(args.version) || args.version < 1) {
        return textResult("需要交付 ID 和有效的版本号。", true);
      }
      const detail = await host.readArtifact(id, args.version);
      const rev = detail?.current_revision;
      if (!rev || rev.artifact_id !== id || rev.version !== args.version) {
        return textResult(`交付版本不存在：${id} v${args.version}`, true);
      }
      if (
        args.expected_sha256 !== undefined &&
        (!rev.sha256 || rev.sha256.toLowerCase() !== args.expected_sha256.trim().toLowerCase())
      ) {
        return textResult("交付内容的 SHA-256 与预期不一致。", true);
      }
      if (rev.content_text !== null) {
        return textResult(
          `# ${rev.title} (id=${rev.artifact_id}, v${rev.version})\n\n${truncate(rev.content_text, 14_000)}`,
        );
      }
      return textResult(
        `产出物「${rev.title}」(id=${rev.artifact_id}, v${rev.version}) 为二进制文件 (${rev.mime_type}, ${rev.size_bytes} bytes)，下载路径：${rev.download_url}`,
      );
    },
  });

  const compactionHooks = hook(CompactionTask, {
    beforeCompact: async ({ messages, instructions }) => {
      let summary;
      try {
        summary = await host.guard.text(
          "compaction",
          "请为下一页对话写一份简洁的中文交接摘要。保留用户目标、约束、关键事实、已作决定、已完成操作及审批结果、未完成事项、相关记忆与每个交付的 (artifact_id, version) 引用。",
          JSON.stringify({ instructions, messages: messages.filter((m) => m.role !== "system") }),
          2048,
        );
      } catch {
        return { kind: "decline" };
      }
      if (!summary) return { kind: "decline" };
      return { kind: "summary", summary: `${summary}\n长期记忆索引：${MEMORY_INDEX_PATH}` };
    },
  });

  const generationHooks = hook(GenerationTask, {
    beforeProviderRequest: async ({ payload }, api, context) => {
      if (
        payload &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        "shiguangBlocked" in payload
      ) {
        return undefined;
      }
      let meta;
      try {
        meta = await readMeta(api, context);
        await host.guard.check(meta.kind === "channel_root");
      } catch (error) {
        return rejectPayload(error);
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
      const maxOutputTokens = COST_BUDGETS[meta.profileCostTier].maxOutputTokens;
      const record = payload as Record<string, unknown>;
      if (typeof record.max_tokens === "number" && record.max_tokens > maxOutputTokens) {
        return { payload: { ...record, max_tokens: maxOutputTokens } };
      }
      return undefined;
    },
    afterResponse: async (message, api, context) => {
      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const run = live?.run;
      await host.guard.observe(message, {
        id: `run_${Number(api.conversationId)}_${Number(run?.first ?? api.taskId)}`,
        sessionId: meta.sessionId,
        source: meta.triggerSource,
        request: `${Number(api.taskId)}:${live?.generation?.attempt ?? 1}`,
        provider: message.provider,
        model: message.model,
      });
    },
  });

  return defineExtension({
    name: "shiguang.core",
    tools: [publishArtifactTool, listArtifactsTool, readArtifactTool],
    hooks: [generationHooks, compactionHooks],
  });
};

export const createShiguangExtensions = (host: ShiguangHost): Extension[] => [
  createMemoryMomentExtension(host),
  createTaskExtension(host),
  createCapabilitiesExtension(host),
  createRemainingShiguangExtension(host),
  createMachineExtension(host),
];

export const createShiguangExtension = (host: ShiguangHost): Extension => {
  const extensions = createShiguangExtensions(host);
  return defineExtension({
    name: "shiguang",
    tools: extensions.flatMap((ext) => ext.tools ?? []),
    sections: extensions.flatMap((ext) => ext.sections ?? []),
    hooks: extensions.flatMap((ext) => ext.hooks ?? []),
  });
};

export const ALL_SHIGUANG_TOOL_NAMES = [
  ...MEMORY_MOMENT_TOOL_NAMES,
  ...TASK_TOOL_NAMES,
  ...CAPABILITIES_TOOL_NAMES,
  "publish_artifact",
  "list_artifacts",
  "read_artifact",
  ...MACHINE_TOOL_NAMES,
] as const;

const MACHINE_TOOL_SET = new Set<string>(MACHINE_TOOL_NAMES);

export const toolsForSet = (
  toolSet: ToolSet,
  allTools: readonly ToolRegistration[],
  options?: { machineOnline?: boolean; allowedTools?: readonly string[] },
): ToolRegistration[] => {
  const allowed = new Set(TOOL_SETS[toolSet]);
  const restricted = options?.allowedTools ? new Set(options.allowedTools) : null;
  return allTools.filter(
    (tool) =>
      allowed.has(tool.name) &&
      (restricted === null || restricted.has(tool.name)) &&
      (options?.machineOnline !== false || !MACHINE_TOOL_SET.has(tool.name)),
  );
};
