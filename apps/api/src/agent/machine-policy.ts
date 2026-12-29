import {
  machineBrowserSchema,
  type MachineBrowserInput,
  type MachineMaintenance,
  type MachineNode,
  type MachineRpcMethod,
  type MachineRpcParamsMap,
} from "@shiguang/shared";
import { z } from "zod";
import {
  validateMachineApprovalSnapshot,
  type ApprovalSnapshot,
  type ApprovalRunBinding,
} from "../lib/approval-policy";
import { ApiError, badRequest, conflict, notFound } from "../lib/errors";
import { classifyCommandRisk, classifyWriteRisk } from "../lib/machine-risk";
import { isSafeExternalUrl } from "../services/link-preview";

export const MEMORY_IMPORT_TOOL_NAMES = [
  "memory_read",
  "memory_list",
  "memory_write",
  "report_result",
] as const;

const MEMORY_IMPORT_TOOL_SET = new Set<string>(MEMORY_IMPORT_TOOL_NAMES);

export const isMemoryImportTool = (name: string): boolean => MEMORY_IMPORT_TOOL_SET.has(name);

export const filterToolsForMemoryImport = <T extends { name: string }>(tools: readonly T[]): T[] =>
  tools.filter((tool) => isMemoryImportTool(tool.name));

export const isEligibleMachineRole = (role?: MachineNode["role"] | null): boolean =>
  role === "primary" || role === "server";

export const supportsMachineMethod = (node: MachineNode, method: MachineRpcMethod): boolean =>
  node.enabled && node.status === "online" && Boolean(node.capabilities?.includes(method));

export const isMachineOnlineForTask = (
  nodes: readonly MachineNode[],
  authorizedMachineId?: string | null,
): boolean =>
  nodes.some(
    (node) =>
      node.enabled &&
      node.status === "online" &&
      node.id === authorizedMachineId &&
      isEligibleMachineRole(node.role),
  );

export function assertMaintenanceConfirm(id: string, input: MachineMaintenance): void {
  if (input.action === "uninstall" && input.confirm !== id) {
    throw badRequest("请确认卸载目标设备");
  }
}

export function assertOwnerBrowserInput(input: MachineBrowserInput): void {
  if (input.action === "resume") throw badRequest("请显式交还控制权");
  if (input.url !== undefined && !isSafeExternalUrl(input.url)) {
    throw badRequest("需要有效的公开网页地址");
  }
  if (input.spaceId !== undefined && input.spaceId > 2) throw badRequest("无效的浏览器空间");
}

/**
 * Single source of truth for Machine authorization and target resolution.
 * - Bound tasks (`boundTarget === null` or string) fail closed on missing grant, role drift, or target mismatch.
 * - Unbound owner routing (`boundTarget === undefined`) selects explicit `target` or the online `primary` Home node.
 */
export function resolveMachineTarget(
  nodes: readonly MachineNode[],
  method: MachineRpcMethod,
  options: {
    target?: string;
    boundTarget?: string | null;
    role?: MachineNode["role"] | null;
  } = {},
): MachineNode {
  const { target, boundTarget, role } = options;
  if (boundTarget !== undefined) {
    if (!boundTarget) {
      throw new ApiError(403, "MACHINE_UNAUTHORIZED", "任务尚未获授权使用设备");
    }
    if (!isEligibleMachineRole(role)) {
      throw new ApiError(403, "MACHINE_UNAUTHORIZED", "任务设备授权无效");
    }
    if (target !== undefined && target !== boundTarget) {
      throw new ApiError(
        403,
        "MACHINE_TARGET_MISMATCH",
        "任务已绑定另一台设备，不能改用模型指定的设备",
      );
    }
    const node = nodes.find((n) => n.id === boundTarget);
    if (!node) throw notFound("指定的电脑不存在");
    if (node.role !== role) throw new ApiError(403, "MACHINE_UNAUTHORIZED", "设备角色已变化");
    if (!node.enabled || node.status !== "online") {
      throw new ApiError(503, "MACHINE_OFFLINE", "指定的电脑不在线");
    }
    if (!supportsMachineMethod(node, method)) {
      throw badRequest(`指定的电脑不支持 ${method}`);
    }
    return node;
  }
  const selected =
    target !== undefined
      ? nodes.find((n) => n.id === target)
      : nodes.find((n) => n.role === "primary" && supportsMachineMethod(n, method));
  if (!selected) throw new ApiError(404, "MACHINE_NOT_FOUND", "电脑不存在");
  if (!selected.enabled || selected.status !== "online") {
    throw new ApiError(503, "MACHINE_OFFLINE", "指定的电脑不在线");
  }
  if (!supportsMachineMethod(selected, method)) {
    throw badRequest(`指定的电脑不支持 ${method}`);
  }
  return selected;
}

/** Explicit targets fail closed. Implicit selection is deterministic and only for the first operation. */
export function selectMachine(
  nodes: readonly MachineNode[],
  method: MachineRpcMethod,
  target?: string,
  boundTarget?: string | null,
  role?: MachineNode["role"] | null,
): string {
  return resolveMachineTarget(nodes, method, { target, boundTarget, role }).id;
}

/** The implicit Home was captured when the task started, not when approval resumed. */
export function taskMachine(
  nodes: readonly MachineNode[],
  homeId: string | null,
  requested: string | undefined,
  method: MachineRpcMethod,
  role: MachineNode["role"] | null = "primary",
): MachineNode {
  return resolveMachineTarget(nodes, method, {
    target: requested,
    boundTarget: homeId ?? null,
    role,
  });
}

const taskBrowserSchema = machineBrowserSchema.extend({
  node_id: z.string().min(1).optional(),
  action: machineBrowserSchema.shape.action.extract([
    "list",
    "open",
    "snapshot",
    "navigate",
    "click",
    "fill",
    "handoff",
    "close",
  ]),
  spaceId: z.union([z.literal(1), z.literal(2)]).default(1),
});
export const browserActions = taskBrowserSchema.shape.action.options;

export function taskBrowser(
  nodes: readonly MachineNode[],
  homeId: string | null,
  args: unknown,
  role?: MachineNode["role"] | null,
) {
  const parsed = taskBrowserSchema.safeParse(args);
  if (!parsed.success) throw new Error("浏览器参数无效，控制权只能由用户在设备页交还。");
  const { node_id, ...input } = parsed.data;
  const { action, spaceId } = input;
  if (action === "navigate" || input.url !== undefined) {
    const raw = input.url ?? "";
    // Reject inputs that URL would silently repair before passing the address to Go.
    const url = /^https?:\/\/[^/\\\s][^\\\s]*$/i.test(raw) && isSafeExternalUrl(raw);
    if (!url || url.href.length > 4096 || (action !== "open" && action !== "navigate")) {
      throw new Error("仅允许打开或导航到不含凭据的公开 HTTP(S) 网页。");
    }
    input.url = url.href;
  }
  if ((action === "click" || action === "fill") && !input.ref?.trim()) {
    throw new Error("请先获取快照并指定元素引用。");
  }
  if ((action === "fill") !== (input.text !== undefined)) {
    throw new Error("仅 fill 需要提供 text。");
  }
  const node = taskMachine(nodes, homeId, node_id, "browser", role);
  if (action === "handoff") taskMachine(nodes, homeId, node.id, "view.release", role);
  // Only fixed metadata may enter the approval card or the persisted gate.
  const approval =
    node.trust_mode === "autonomous" || action === "list" || action === "snapshot"
      ? null
      : {
          summary: `${node.name} · 浏览器空间 ${spaceId} · ${action}`,
          riskLevel: "high" as const,
          editableFields: [],
          payload: { node_id: node.id, name: node.name, action, spaceId },
        };
  return { node, input, approval };
}

/** 工具层已核对调用身份和参数。这里按派发时的设备信任策略重判，并核对审批是否仍有效。 */
export function assertTaskDispatch<M extends MachineRpcMethod>(
  node: MachineNode,
  method: M,
  params: MachineRpcParamsMap[M],
  context: {
    approvalId?: string;
    approval: ApprovalSnapshot | null;
    boundRun: ApprovalRunBinding | null;
    now: number;
  },
) {
  const { approvalId, approval, boundRun, now } = context;
  if (!approvalId && !requiresTaskApproval(node, method, params)) return;
  if (
    !approval ||
    approval.id !== approvalId ||
    approval.status !== "approved" ||
    approval.edited_params_json !== null
  ) {
    throw conflict("设备权限已变化，请重新发起审批。");
  }
  const check = validateMachineApprovalSnapshot(approval, {
    toolName: `machine_${method}`,
    machineId: node.id,
    boundRun,
    now,
    requireActiveRun: true,
  });
  if (!check.ok) throw conflict(check.reason);
}

function requiresTaskApproval<M extends MachineRpcMethod>(
  node: MachineNode,
  method: M,
  params: MachineRpcParamsMap[M],
): boolean {
  switch (method) {
    case "exec":
      return Boolean(
        machineApproval(node, method, (params as MachineRpcParamsMap["exec"]).command),
      );
    case "write":
      return Boolean(machineApproval(node, method, (params as MachineRpcParamsMap["write"]).path));
    case "browser":
      return Boolean(taskBrowser([node], node.id, params, node.role).approval);
    default:
      return false;
  }
}

export function machineApproval(node: MachineNode, method: "exec" | "write", input: string) {
  if (node.trust_mode === "autonomous") return null;
  const risk = method === "exec" ? classifyCommandRisk(input) : classifyWriteRisk(input, true);
  if (!risk.requiresApproval) return null;
  return {
    summary: `${node.name} · ${risk.reason}`,
    riskLevel: risk.level,
    editableFields: [],
    payload: {
      node_id: node.id,
      name: node.name,
      ...(method === "exec" ? { command: input } : { path: input }),
    },
  };
}
