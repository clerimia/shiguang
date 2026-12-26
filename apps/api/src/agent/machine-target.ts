import { machineBrowserSchema, type MachineNode, type MachineRpcMethod } from "@shiguang/shared";
import { z } from "zod";
import { classifyCommandRisk, classifyWriteRisk } from "../lib/machine-risk";
import { isSafeExternalUrl } from "../services/link-preview";

/** The implicit Home was captured when the task started, not when approval resumed. */
export function taskMachine(
  nodes: MachineNode[],
  homeId: string | null,
  requested: string | undefined,
  method: MachineRpcMethod,
) {
  const id = requested ?? homeId;
  if (!id) throw new Error("未指定设备，且没有可用的专属电脑");
  const node = nodes.find((n) => n.id === id);
  if (!node || !node.enabled || node.status !== "online") throw new Error(`设备 ${id} 不可用`);
  if (!node.capabilities?.includes(method)) throw new Error(`设备 ${node.name} 不支持 ${method}`);
  return node;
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

export function taskBrowser(nodes: MachineNode[], homeId: string | null, args: unknown) {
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
  const node = taskMachine(nodes, homeId, node_id, "browser");
  if (action === "handoff") taskMachine(nodes, homeId, node.id, "view.release");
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
