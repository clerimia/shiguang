import {
  defineExtension,
  defineSignal,
  defineTool,
  LiveDoc,
  type Extension,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  newId,
  type Channel,
  type MachineBrowserInput,
  type MachineBrowserResult,
  type MachineExecResult,
  type MachineListResult,
  type MachineNode,
  type MachineReadResult,
  type MachineWriteResult,
  type MessageLineage,
  type MessagePart,
  type OutboxMessage,
  type TaskRunStatus,
} from "@shiguang/shared";
import {
  computeApprovalScopeDigest,
  normalizeMachineApprovalScope,
  normalizeMachineExecCwd,
} from "../../lib/approval-policy";
import { truncate } from "../../lib/text";
import { browserActions, machineApproval, taskBrowser, taskMachine } from "../machine-policy";
import type { MemoryMomentHost } from "./memory-moment";
import { readMeta, resolveLineageFromInputs, textResult, type ShiguangSessionMeta } from "./shared";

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

type MachineBinding = Pick<MachineNode, "id" | "role"> & { approvalId?: string };

// 审批标识仅来自当前工具任务的持久化上下文，不能从模型输入或设备响应推断。
const executionBinding = (node: MachineNode, approvalId?: string): MachineBinding => ({
  id: node.id,
  role: node.role,
  ...(approvalId ? { approvalId } : {}),
});

export interface MachineHost extends Pick<MemoryMomentHost, "readRunInputs"> {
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
  syncTaskParts(taskId: string): Promise<void>;
}

export async function evaluateMachineApproval(
  host: Pick<MachineHost, "machineNodes">,
  call: { name: string; arguments: JsonObject },
  meta: ShiguangSessionMeta,
) {
  const args = call.arguments;
  if (call.name === "machine_browser") {
    const { node, input, approval } = taskBrowser(
      await host.machineNodes(),
      meta.homeId,
      args,
      meta.machineRole,
    );
    if (!approval) return null;
    const scope = normalizeMachineApprovalScope(
      "machine_browser",
      input as unknown as Record<string, unknown>,
      node.id,
    );
    if (!scope) throw new Error("无法生成浏览器审批授权摘要。");
    return { ...approval, scopeDigest: await computeApprovalScopeDigest(scope) };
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
  const risk = machineApproval(node, method, String(method === "exec" ? args.command : args.path));
  if (!risk) return null;
  const scopeArgs: Record<string, unknown> =
    method === "exec"
      ? { command: args.command, cwd: args.cwd, timeout_ms: args.timeout_ms }
      : { path: args.path, content: args.content, append: Boolean(args.append) };
  const scope = normalizeMachineApprovalScope(call.name, scopeArgs, node.id);
  if (!scope) throw new Error("无法生成设备审批授权摘要。");
  // 仅将脱敏元数据放入公开审批卡片 payload；完整参数（如 write.content / exec.timeout_ms）仅参与摘要绑定。
  const payload =
    method === "exec"
      ? { ...risk.payload, cwd: normalizeMachineExecCwd(args.cwd) }
      : { ...risk.payload, append: Boolean(args.append) };
  return { ...risk, payload, scopeDigest: await computeApprovalScopeDigest(scope) };
}

export const createMachineExtension = (host: MachineHost): Extension => {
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
          binding: executionBinding(node, approvalId),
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
          binding: executionBinding(node, approvalId),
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
          return textResult(`${label}浏览器接管已过期，控制权尚未交还，请勿继续自动化。`, true);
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
        const result = await host.machineBrowser(
          node.id,
          input,
          executionBinding(node, approvalId),
        );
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

  return defineExtension({
    name: "shiguang.machine",
    tools: [
      deviceListTool,
      machineListTool,
      machineReadTool,
      machineWriteTool,
      machineExecTool,
      machineBrowserTool,
    ],
  });
};
