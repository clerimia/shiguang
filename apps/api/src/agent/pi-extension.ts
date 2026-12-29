import { copyJson } from "@earendil-works/chord/json";
import {
  CompactionTask,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  ToolTask,
  type Extension,
  type JsonObject,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  ArtifactDetail,
  ArtifactSummary,
  ArtifactType,
  EditableField,
  MachineBrowserInput,
  MachineBrowserResult,
  MachineExecResult,
  MachineListResult,
  MachineNode,
  MachineReadResult,
  MachineWriteResult,
  MessagePart,
  RiskLevel,
  ToolSet,
} from "@shiguang/shared";
import { artifactTypeSchema, newId, publishArtifactInputSchema } from "@shiguang/shared";
import type { ModelGuard } from "../durable/model-guard";
import type { ApprovalDecision, ApprovalRow } from "../durable/repos/approvals";
import { MEMORY_INDEX_PATH } from "../durable/repos/memory";
import { truncate } from "../lib/text";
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
  readActiveRunInputs,
  readMeta,
  refKey,
  resolveLineageFromInputs,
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
import { browserActions, machineApproval, taskBrowser, taskMachine } from "./machine-target";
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

/**
 * Browser human takeover signal. Delivered exactly once on explicit
 * view release (after stopping human input and releasing the device lock).
 */
export const BrowserHandoffSignal = defineSignal({
  name: "shiguang.browser_handoff",
  version: 1,
  schema: obj({
    released: bool(),
    reason: opt(str()),
  }),
});

/* ------------------------------------------------------------------ */
/* Host Adapter Contract (zero Cloudflare dependency)                  */
/* ------------------------------------------------------------------ */

type MachineBinding = Pick<MachineNode, "id" | "role">;
export interface ShiguangHost extends MemoryMomentHost, TaskExtensionHost {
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

  /* VPS Machine */
  machineNodes(): Promise<MachineNode[]>;
  machineBrowser(
    nodeId: string,
    input: MachineBrowserInput,
    binding: MachineBinding,
  ): Promise<MachineBrowserResult>;
  machineList(input: {
    nodeId: string;
    binding: MachineBinding;
    path?: string;
    recursive?: boolean;
    maxEntries?: number;
  }): Promise<MachineListResult>;
  machineRead(input: {
    nodeId: string;
    binding: MachineBinding;
    path: string;
    offset?: number;
    maxBytes?: number;
    encoding?: "utf8" | "base64";
  }): Promise<MachineReadResult>;
  machineWrite(input: {
    nodeId: string;
    binding: MachineBinding;
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    createDirs?: boolean;
    append?: boolean;
  }): Promise<MachineWriteResult>;
  machineExec(input: {
    nodeId: string;
    binding: MachineBinding;
    command: string;
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
  }): Promise<MachineExecResult>;

  /* MCP */
  listMcpServersInfo(): Promise<
    Array<{ id: string; name: string; enabled: boolean; requireApproval: boolean }>
  >;
  listMcpToolsForServer(serverId: string): Promise<Array<{ name: string; description?: string }>>;
  callMcpTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;

  searchWeb(query: string): Promise<string>;
  fetchPage(url: string): Promise<string>;

  /* Generic Approvals */
  createApprovalIfAbsent(input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
    toolTaskId: number;
    toolName: string;
    toolCallId: string;
    actionSummary: string;
    riskLevel: RiskLevel;
    params: Record<string, unknown>;
    editableFields?: EditableField[];
    authorizedMachineId?: string | null;
    expiresAt: number;
  }): Promise<boolean>;
  finalizeApproval(
    approvalId: string,
    status: ApprovalDecision,
    now: number,
    edited?: Record<string, string>,
  ): Promise<ApprovalRow | null>;
  recordApprovalExecution(approvalId: string, result: Record<string, unknown>): Promise<void>;

  /* Browser Handoff (optional for minimal unit test doubles) */
  createBrowserHandoffIfAbsent?(input: {
    id: string;
    nodeId: string;
    nodeName: string;
    spaceId: 1 | 2;
    sessionId: string;
    taskId: string | null;
    runId: string | null;
    toolTaskId: number | null;
    canView: boolean;
    canRelease: boolean;
    expiresAt: number;
  }): Promise<boolean>;
  finalizeBrowserHandoff?(
    id: string,
    status: "released" | "cancelled" | "expired",
    now: number,
  ): Promise<{ status: "waiting" | "released" | "cancelled" | "expired" } | null>;
}

/* ------------------------------------------------------------------ */
/* Remaining Domain Slices (Artifacts, Machine, MCP, Runtime)   */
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

  /* ---------------------------------------------------------------- */
  /* Personal VPS Machine tools                                        */
  /* ---------------------------------------------------------------- */

  const deviceListTool = defineTool({
    name: "device_list",
    description:
      "列出设备及其 ID、用途、状态和能力。只有明确指定目标时才将其 ID 传给 machine_*；不得在失败时换机。",
    replay: "safe",
    parameters: obj({}),
    execute: async () =>
      textResult(
        JSON.stringify(
          (await host.machineNodes()).map(
            ({ id, name, role, trust_mode, status, enabled, capabilities }) => ({
              id,
              name,
              role,
              trust_mode,
              status,
              enabled,
              capabilities,
            }),
          ),
        ),
      ),
  });
  const nodeId = opt(str({ description: "device_list 返回的设备 ID，缺省只用本次任务的专属电脑" }));
  const machineListTool = defineTool({
    name: "machine_list",
    description: "列出个人 VPS 工作区内的文件与目录（只读）。",
    replay: "safe",
    parameters: obj({
      node_id: nodeId,
      path: opt(str({ description: "相对路径，默认 ." })),
      recursive: opt(bool()),
      max_entries: opt(int({ minimum: 1, maximum: 500 })),
    }),
    execute: async (args, api, context) => {
      try {
        const meta = await readMeta(api, context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "list",
          meta.machineRole,
        );

        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineList({
          nodeId: node.id,
          binding: { id: node.id, role: node.role },
          path: args.path ?? ".",
          recursive: args.recursive ?? false,
          maxEntries: args.max_entries ?? 200,
        });
        if (res.entries.length === 0) return textResult(label + `目录 ${res.path} 为空。`);
        const lines = res.entries.map(
          (e) => `${e.kind === "dir" ? "[DIR]" : "[FILE]"} ${e.path} (${e.sizeBytes}B)`,
        );
        if (res.truncated) lines.push("...（已截断）");
        return textResult(label + lines.join("\n"));
      } catch (err) {
        return textResult(
          `VPS 调用失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  });

  const machineReadTool = defineTool({
    name: "machine_read",
    description: "读取个人 VPS 工作区内的文件内容（只读）。",
    replay: "safe",
    parameters: obj({
      node_id: nodeId,
      path: str({ description: "相对工作区的文件路径" }),
      offset: opt(int({ minimum: 0 })),
      max_bytes: opt(int({ minimum: 1, maximum: 262_144 })),
    }),
    execute: async (args, api, context) => {
      try {
        const meta = await readMeta(api, context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "read",
          meta.machineRole,
        );

        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineRead({
          nodeId: node.id,
          binding: { id: node.id, role: node.role },
          path: args.path,
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.max_bytes !== undefined ? { maxBytes: args.max_bytes } : {}),
        });
        return textResult(
          `${label}${truncate(res.content, 16_000)}${res.truncated ? "\n\n...（内容已截断）" : ""}`,
        );
      } catch (err) {
        return textResult(
          `VPS 读取失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  });

  const machineWriteTool = defineTool({
    name: "machine_write",
    description: "在个人 VPS 工作区内写入文件。按设备信任策略审批。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      path: str({ description: "相对工作区的文件路径" }),
      content: str(),
      append: opt(bool()),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      try {
        const meta = await readMeta(api, context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "write",
          meta.machineRole,
        );
        if (machineApproval(node, "write", args.path) && !approvalId)
          return textResult("设备权限已变化，请重新发起审批。", true);
        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineWrite({
          nodeId: node.id,
          binding: { id: node.id, role: node.role },
          path: args.path,
          content: args.content,
          createDirs: true,
          append: args.append ?? false,
        });
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: true, ...res });
        }
        return textResult(label + `已写入工作区 ${res.path}（${res.bytesWritten} bytes）。`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`VPS 写入失败：${message}`, true);
      }
    },
  });

  const machineExecTool = defineTool({
    name: "machine_exec",
    description: "在个人 VPS 工作区内执行 Shell 命令。按设备信任策略审批。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      command: str({ description: "Shell 命令" }),
      cwd: opt(str({ description: "相对工作区的子目录" })),
      timeout_ms: opt(int({ minimum: 100, maximum: 120_000 })),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      try {
        const meta = await readMeta(api, context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "exec",
          meta.machineRole,
        );
        if (machineApproval(node, "exec", args.command) && !approvalId)
          return textResult("设备权限已变化，请重新发起审批。", true);
        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineExec({
          nodeId: node.id,
          binding: { id: node.id, role: node.role },
          command: args.command,
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        });
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, {
            ok: res.exitCode === 0,
            exitCode: res.exitCode,
            timedOut: res.timedOut,
            durationMs: res.durationMs,
          });
        }
        const summary = [
          `exitCode=${res.exitCode ?? "null"} durationMs=${res.durationMs}${res.timedOut ? " [TIMED OUT]" : ""}${res.truncated ? " [TRUNCATED]" : ""}`,
          res.stdout ? `STDOUT:\n${truncate(res.stdout, 8_000)}` : "",
          res.stderr ? `STDERR:\n${truncate(res.stderr, 4_000)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        return textResult(label + summary, res.exitCode !== 0 || res.timedOut);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`VPS 执行失败：${message}`, true);
      }
    },
  });

  const browserHandoff =
    "用户已接管，请暂停该设备的自动化。请用户在「设置 → 能力 → 设备」完成操作并显式交还控制权，关闭画面不会交还。";
  const machineBrowserTool = defineTool({
    name: "machine_browser",
    description:
      "操作声明 browser 能力的设备。先 snapshot 获取元素引用，登录和验证用 handoff 交给用户。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      action: oneOf(browserActions),
      spaceId: opt(int({ minimum: 1, maximum: 2, description: "1 持久（默认），2 临时" })),
      name: opt(str({ maxLength: 120 })),
      url: opt(
        str({ maxLength: 4096, description: "open 可选、navigate 必填的公开 HTTP(S) 网页地址" }),
      ),
      ref: opt(str({ maxLength: 256, description: "click / fill 的快照元素引用" })),
      text: opt(str({ maxLength: 8192, description: "fill 的内容，禁止填写登录凭据或验证码" })),
    }),
    execute: async (args, api, context) => {
      const checkpoint = api.checkpoint as
        | {
            handoffId?: string;
            nodeId?: string;
            nodeName?: string;
            spaceId?: 1 | 2;
            expiresAt?: number;
          }
        | undefined;
      if (checkpoint?.handoffId) {
        const meta = await readMeta(api, context);
        const label = `${checkpoint.nodeName ?? ""} (${checkpoint.nodeId ?? ""})\n`;
        const state = await api.readSignal(BrowserHandoffSignal, checkpoint.handoffId, context);
        const decision =
          state?.kind === "expired" || (checkpoint.expiresAt ?? Infinity) <= api.now()
            ? "expired"
            : state?.kind === "value" && state.value.released
              ? "released"
              : "cancelled";
        const finalized = await host.finalizeBrowserHandoff?.(
          checkpoint.handoffId,
          decision,
          api.now(),
        );
        const effectiveStatus = finalized?.status ?? decision;
        if (meta.kind === "task" && effectiveStatus === "released") {
          await host.updateRunStatus(meta.runId, "running", api.now());
          await host.syncTaskParts(meta.taskId);
        }
        if (effectiveStatus === "released") {
          return textResult(
            `${label}用户已显式交还浏览器控制权（空间 ${checkpoint.spaceId ?? 1}），可继续操作。`,
          );
        }
        if (effectiveStatus === "expired") {
          return textResult(
            `${label}浏览器接管已过期，控制权尚未交还，请勿继续自动化。`,
            true,
          );
        }
        return textResult(`${label}浏览器接管已取消，未恢复操作。`, true);
      }

      const approvalId = await api.memo<string>("approvalId", context);
      let label = "";
      try {
        const meta = await readMeta(api, context);
        const { node, input, approval } = taskBrowser(
          await host.machineNodes(),
          meta.homeId,
          args,
          meta.machineRole,
        );
        label = `${node.name} (${node.id})\n`;
        if (approval && !approvalId)
          return textResult(label + "设备权限已变化，请重新发起审批。", true);
        const result = await host.machineBrowser(node.id, input, { id: node.id, role: node.role });
        if (approvalId) await host.recordApprovalExecution(approvalId, { ok: true });
        if (
          input.action === "handoff" &&
          meta.kind === "task" &&
          host.createBrowserHandoffIfAbsent
        ) {
          const handoffId = await api.memo("browserHandoffId", newId("bh"), context);
          const expiresAt = await api.memo(
            "browserHandoffExpiresAt",
            api.now() + 30 * 60_000,
            context,
          );
          const spaceId: 1 | 2 = input.spaceId === 2 ? 2 : 1;
          const canView = Boolean(node.capabilities?.includes("browser.view"));
          const canRelease = Boolean(node.capabilities?.includes("view.release"));
          const inserted = await host.createBrowserHandoffIfAbsent({
            id: handoffId,
            nodeId: node.id,
            nodeName: node.name,
            spaceId,
            sessionId: meta.sessionId,
            taskId: meta.taskId,
            runId: meta.runId || null,
            toolTaskId: Number(api.taskId),
            canView,
            canRelease,
            expiresAt,
          });
          if (inserted) {
            await host.updateRunStatus(meta.runId, "waiting", api.now());
            await host.syncTaskParts(meta.taskId);
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            const inputs = host.readRunInputs
              ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
              : [];
            const { lineage } = resolveLineageFromInputs(meta, inputs, false);
            const handoffPart: MessagePart = {
              type: "browser_handoff",
              handoff_id: handoffId,
              node_id: node.id,
              node_name: node.name,
              space_id: spaceId,
              task_id: meta.taskId,
              run_id: meta.runId || null,
              can_view: canView,
              can_release: canRelease,
              status: "waiting",
              expires_at: new Date(expiresAt).toISOString(),
            };
            await Promise.all([
              host.postOutboxMessage({
                channel: `task:${meta.taskId}`,
                sourceChannel: meta.targetChannel,
                parts: [handoffPart],
                notified: false,
                isFinal: false,
                lineage,
                runAnswerId: `bh:${handoffId}`,
              }),
              host.postOutboxMessage({
                channel: `chat:${meta.targetChannel}`,
                sourceChannel: meta.targetChannel,
                parts: [handoffPart],
                notified: true,
                isFinal: false,
                lineage: { ...lineage, source_channel: meta.targetChannel },
                runAnswerId: `bh:${handoffId}:chat`,
              }),
            ]);
          }
          return {
            kind: "sleep",
            checkpoint: {
              handoffId,
              nodeId: node.id,
              nodeName: node.name,
              spaceId,
              expiresAt,
            },
            signals: [BrowserHandoffSignal.key(handoffId)],
            until: expiresAt,
          };
        }
        const userControlled =
          input.action === "handoff" ||
          (input.action === "list" && result.text === "user") ||
          result.spaces?.some((space) => space.ownership === "user");
        const lines = [userControlled ? browserHandoff : "", result.text];
        if (result.spaces) lines.push(JSON.stringify(result.spaces));
        return textResult(label + lines.filter(Boolean).join("\n"));
      } catch (error) {
        if (approvalId) await host.recordApprovalExecution(approvalId, { ok: false });
        const message = error instanceof Error ? error.message : String(error);
        if (/user controls this device|view\.release|用户已接管/i.test(message)) {
          return textResult(label + browserHandoff, true);
        }
        return textResult(label + `浏览器调用失败：${message}`, true);
      }
    },
  });

  /* ---------------------------------------------------------------- */
  /* MCP Tools                                                         */
  /* ---------------------------------------------------------------- */

  const mcpListToolsTool = defineTool({
    name: "mcp_list_tools",
    description: "列出已启用的 MCP 服务及其可用工具。",
    replay: "safe",
    parameters: obj({
      server_id: opt(str({ description: "可选：只查询指定 MCP 服务 ID" })),
    }),
    execute: async (args) => {
      const servers = (await host.listMcpServersInfo()).filter(
        (s) => s.enabled && (!args.server_id || s.id === args.server_id),
      );
      if (servers.length === 0) return textResult("当前没有已启用的 MCP 服务。");
      const lines: string[] = [];
      for (const s of servers) {
        try {
          const tools = await host.listMcpToolsForServer(s.id);
          lines.push(`## ${s.name} (server_id=${s.id}, requireApproval=${s.requireApproval})`);
          if (tools.length === 0) lines.push("  （无工具）");
          for (const t of tools) {
            lines.push(`  - ${t.name}${t.description ? `：${t.description}` : ""}`);
          }
        } catch (err) {
          lines.push(
            `## ${s.name} (server_id=${s.id}) — 获取失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  const mcpCallToolDef = defineTool({
    name: "mcp_call",
    description:
      "调用已启用 MCP 服务上的工具。若该服务开启了「需要审批」，系统会挂起等待人工确认后再执行。",
    replay: "safe",
    parameters: obj({
      server_id: str({ description: "MCP 服务 ID" }),
      tool_name: str({ description: "工具名" }),
      arguments_json: opt(str({ description: "JSON 字符串形式的工具参数，默认 {}" })),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      let parsedArgs: Record<string, unknown> = {};
      if (args.arguments_json?.trim()) {
        try {
          const raw = JSON.parse(args.arguments_json);
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            parsedArgs = raw as Record<string, unknown>;
          }
        } catch {
          return textResult("arguments_json 不是合法 JSON 对象。", true);
        }
      }
      try {
        const res = await host.callMcpTool(
          args.server_id.trim(),
          args.tool_name.trim(),
          parsedArgs,
        );
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, {
            ok: !res.isError,
            preview: truncate(res.text, 500),
          });
        }
        return textResult(truncate(res.text, 12_000), res.isError);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`MCP 调用失败：${message}`, true);
      }
    },
  });

  const webSearchTool = defineTool({
    name: "web_search",
    description: "联网搜索公开信息（需要配置 Tavily）。",
    replay: "safe",
    parameters: obj({ query: str() }),
    execute: async (args) => textResult(truncate(await host.searchWeb(args.query.trim()), 8_000)),
  });

  const webFetchTool = defineTool({
    name: "web_fetch",
    description: "读取网页正文纯文本（只读）。",
    replay: "safe",
    parameters: obj({ url: str() }),
    execute: async (args) => textResult(truncate(await host.fetchPage(args.url.trim()), 12_000)),
  });

  /* ---------------------------------------------------------------- */
  /* Machine and MCP HITL Approval Hook (ToolPark + ApprovalSignal) */
  /* ---------------------------------------------------------------- */

  const evaluateApprovalNeed = async (call: {
    name: string;
    arguments: JsonObject;
  }): Promise<{
    summary: string;
    riskLevel: RiskLevel;
    editableFields: EditableField[];
    payload: Record<string, unknown>;
  } | null> => {
    if (call.name === "mcp_call") {
      const serverId = typeof call.arguments.server_id === "string" ? call.arguments.server_id : "";
      const toolName = typeof call.arguments.tool_name === "string" ? call.arguments.tool_name : "";
      const servers = await host.listMcpServersInfo();
      const server = servers.find((s) => s.id === serverId);
      if (!server || !server.requireApproval) return null;
      return {
        summary: `调用 MCP 工具 ${server.name}/${toolName}`,
        riskLevel: "high",
        editableFields: [
          {
            key: "arguments_json",
            label: "参数 JSON",
            type: "textarea",
            value:
              typeof call.arguments.arguments_json === "string"
                ? call.arguments.arguments_json
                : "{}",
          },
        ],
        payload: {
          server_id: serverId,
          server_name: server.name,
          tool_name: toolName,
          arguments_json: call.arguments.arguments_json ?? "{}",
        },
      };
    }

    return null;
  };

  const toolHooks = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const sessionMeta = await readMeta(api, context);
      const machineGate = async () => {
        const args = call.arguments as JsonObject;
        const meta = await readMeta(api, context);
        if (call.name === "machine_browser") {
          return taskBrowser(await host.machineNodes(), meta.homeId, args, meta.machineRole)
            .approval;
        }
        const method = call.name === "machine_exec" ? "exec" : "write";
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          typeof args.node_id === "string" ? args.node_id : undefined,
          method,
          meta.machineRole,
        );
        // A parked operation must still wait for its decision if the trust setting changes.
        const risk = machineApproval(
          node,
          method,
          String(method === "exec" ? args.command : args.path),
        );
        if (!risk) return null;
        return { ...risk, payload: { ...risk.payload, cwd: args.cwd ?? "." } };
      };
      const isMachine =
        call.name === "machine_exec" ||
        call.name === "machine_write" ||
        call.name === "machine_browser";
      let gate: Awaited<ReturnType<typeof evaluateApprovalNeed>>;
      if (isMachine) {
        // Resuming a rejection or expiry does not require the device to be online.
        type SavedGate = Awaited<ReturnType<typeof machineGate>>;
        const saved = await api.memo<SavedGate>("machineGate", context);
        if (saved !== undefined) gate = saved;
        else {
          let decision: SavedGate;
          try {
            decision = await machineGate();
          } catch (error) {
            return { block: error instanceof Error ? error.message : "设备不可用" };
          }
          gate = await api.memo("machineGate", decision, context);
        }
      } else {
        gate = await evaluateApprovalNeed({
          name: call.name,
          arguments: call.arguments as unknown as JsonObject,
        });
      }
      const gatedNodeId =
        gate && typeof gate.payload.node_id === "string" ? gate.payload.node_id : undefined;
      if (isMachine && gatedNodeId && gatedNodeId !== sessionMeta.homeId) {
        return { block: "审批目标设备与任务绑定设备不一致" };
      }
      if (!gate) return undefined;

      const approvalId = await api.memo("approvalId", newId("approval"), context);
      const expiresAt = await api.memo("expiresAt", api.now() + 48 * 60 * 60 * 1000, context);
      const state = await api.readSignal(ApprovalSignal, approvalId, context);
      const meta = await readMeta(api, context);

      if (state === undefined) {
        const inserted = await host.createApprovalIfAbsent({
          id: approvalId,
          sessionId: meta.sessionId,
          taskId: meta.kind === "task" ? meta.taskId : null,
          runId: meta.runId || null,
          toolTaskId: Number(api.taskId),
          toolName: call.name,
          toolCallId: call.id,
          authorizedMachineId: meta.kind === "task" ? meta.homeId : null,
          actionSummary: gate.summary,
          riskLevel: gate.riskLevel,
          params: gate.payload,
          editableFields: gate.editableFields,
          expiresAt,
        });
        if (inserted) {
          if (meta.kind === "task") {
            await host.updateRunStatus(meta.runId, "waiting", api.now());
            await host.syncTaskParts(meta.taskId);
          }
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const { inputs } = await readActiveRunInputs(api, live?.run?.first, undefined, context);
          const { lineage } = resolveLineageFromInputs(meta, inputs, false);
          const approvalPart: MessagePart = {
            type: "approval_request",
            approval_id: approvalId,
            task_id: meta.kind === "task" ? meta.taskId : null,
            run_id: meta.runId || null,
            tool_name: call.name,
            action_summary: gate.summary,
            risk_level: gate.riskLevel,
            status: "pending",
            expires_at: new Date(expiresAt).toISOString(),
            payload: gate.payload,
            editable_fields: gate.editableFields,
          };
          if (meta.kind === "task") {
            const targetChat = `chat:${meta.targetChannel}`;
            await Promise.all([
              host.postOutboxMessage({
                channel: `task:${meta.taskId}`,
                sourceChannel: meta.targetChannel,
                parts: [approvalPart],
                notified: false,
                isFinal: false,
                lineage,
                runAnswerId: `approval:${approvalId}`,
              }),
              host.postOutboxMessage({
                channel: targetChat,
                sourceChannel: meta.targetChannel,
                parts: [approvalPart],
                notified: true,
                isFinal: false,
                lineage: { ...lineage, source_channel: meta.targetChannel },
                runAnswerId: `approval:${approvalId}:chat`,
              }),
            ]);
          } else {
            await host.postOutboxMessage({
              channel: meta.channel,
              sourceChannel: lineage.source_channel,
              parts: [approvalPart],
              notified: true,
              isFinal: false,
              lineage,
              runAnswerId: `approval:${approvalId}`,
            });
          }
        }
        return {
          sleep: {
            signals: [ApprovalSignal.key(approvalId)],
            until: expiresAt,
          },
        };
      }

      const decision =
        state.kind === "expired" ? "expired" : state.value.approved ? "approved" : "rejected";
      const edits = state.kind !== "expired" && state.value.edited_params_json;
      const approval = await host.finalizeApproval(
        approvalId,
        decision,
        api.now(),
        edits ? JSON.parse(edits) : undefined,
      );
      if (meta.kind === "task") {
        await host.updateRunStatus(meta.runId, "running", api.now());
        await host.syncTaskParts(meta.taskId);
      }
      if (decision === "expired" || approval?.status === "expired") {
        return { block: "审批已超过 48 小时有效期，未执行高风险操作。" };
      }
      // A signal alone cannot override a concurrent cancellation or expiry.
      if (decision !== "approved" || approval?.status !== "approved") {
        return { block: `用户已拒绝此次操作（${call.name}），未执行。` };
      }
      if (!isMachine && approval.edited_params_json) {
        const edited = JSON.parse(approval.edited_params_json) as Record<string, string>;
        return { arguments: { ...call.arguments, ...edited } as JsonObject };
      }
      return undefined;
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
    tools: [
      webSearchTool,
      webFetchTool,
      publishArtifactTool,
      listArtifactsTool,
      readArtifactTool,
      deviceListTool,
      machineListTool,
      machineReadTool,
      machineWriteTool,
      machineExecTool,
      machineBrowserTool,
      mcpListToolsTool,
      mcpCallToolDef,
    ],
    hooks: [toolHooks, generationHooks, compactionHooks],
  });
};

export const createShiguangExtensions = (host: ShiguangHost): Extension[] => [
  createMemoryMomentExtension(host),
  createTaskExtension(host),
  createRemainingShiguangExtension(host),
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
  "web_search",
  "web_fetch",
  "publish_artifact",
  "list_artifacts",
  "read_artifact",
  ...MACHINE_TOOL_NAMES,
  "mcp_list_tools",
  "mcp_call",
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
