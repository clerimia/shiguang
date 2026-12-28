import { machineBrowserSchema, type MachineNode, type MachineRpcMethod } from "@shiguang/shared";
import { z } from "zod";
import { classifyCommandRisk, classifyWriteRisk } from "../lib/machine-risk";
import { isSafeExternalUrl } from "../services/link-preview";

export interface MachineAuthScope {
  homeId: string | null;
  authorizedMachineIds: readonly string[];
}

/**
 * Resolve and authorize a target machine for an RPC call.
 * Implicit Home access was captured when the task started (`scope.homeId`) and is only
 * valid while that node still holds `role === "primary"`; all other targets (including a
 * demoted former Home) must appear in `scope.authorizedMachineIds`.
 */
export function taskMachine(
  nodes: MachineNode[],
  scope: MachineAuthScope,
  requested: string | undefined,
  method: MachineRpcMethod,
): MachineNode {
  const id = requested ?? scope.homeId;
  if (!id) throw new Error("未指定设备，且没有可用的专属电脑");
  const node = nodes.find((n) => n.id === id);
  if (!node || !node.enabled || node.status !== "online") throw new Error(`设备 ${id} 不可用`);
  const isImplicitHome = scope.homeId !== null && id === scope.homeId && node.role === "primary";
  if (!isImplicitHome && !scope.authorizedMachineIds.includes(id)) {
    throw new Error(`未授权操作设备 ${node.name} (${node.id})，请先由主人明确指定目标设备`);
  }
  if (!node.capabilities?.includes(method)) throw new Error(`设备 ${node.name} 不支持 ${method}`);
  return node;
}

/** Authorize an explicit machine ID against the active run scope and required capability. */
export function authorizeMachineId(
  nodes: MachineNode[],
  scope: MachineAuthScope,
  targetId: string,
  method: MachineRpcMethod,
): MachineNode {
  return taskMachine(nodes, scope, targetId, method);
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

export function taskBrowser(nodes: MachineNode[], scope: MachineAuthScope, args: unknown) {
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
  const node = taskMachine(nodes, scope, node_id, "browser");
  if (action === "handoff") taskMachine(nodes, scope, node.id, "view.release");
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
