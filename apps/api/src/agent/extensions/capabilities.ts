import {
  defineExtension,
  defineTool,
  hook,
  LiveDoc,
  ToolTask,
  type Extension,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
  newId,
  type Channel,
  type MachineNode,
  type MessageLineage,
  type OutboxMessage,
  type TaskRunStatus,
  type EditableField,
  type MessagePart,
  type RiskLevel,
} from "@shiguang/shared";
import { type SkillLoadResult, isMcpToolAllowed } from "../../durable/repos/capabilities";
import {
  attachApprovalScopeDigest,
  computeApprovalScopeDigest,
  isMachineApprovalTool,
  isTerminalRunStatus,
  matchesApprovedMachineArguments,
  matchesApprovedMcpArguments,
  normalizeMcpApprovalScope,
  parseApprovalEditRecord,
  readMcpArgumentsObject,
  resolveMcpEditedArguments,
  sanitizeApprovalPublicPayload,
  validateMachineApprovalSnapshot,
  validateMcpApprovalSnapshot,
  type ApprovalDecision,
  type ApprovalRunBinding,
  type ApprovalSnapshot,
} from "../../lib/approval-policy";
import { truncate } from "../../lib/text";
import { taskBrowser, taskMachine } from "../machine-policy";
import { CAPABILITIES_TOOL_NAMES, TOOL_SETS } from "../profile";
import { isMemoryImportTool } from "../machine-policy";
import { evaluateMachineApproval } from "./machine";
import {
  ApprovalSignal,
  readActiveRunInputs,
  readMeta,
  resolveLineageFromInputs,
  textResult,
} from "./shared";

export interface CapabilityMcpServerInfo {
  id: string;
  name: string;
  enabled: boolean;
  requireApproval: boolean;
  allowedTools: readonly string[] | null;
}

export interface CapabilitiesHost {
  machineNodes(): Promise<MachineNode[]>;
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
  listMcpServersInfo(): Promise<CapabilityMcpServerInfo[]>;
  listMcpToolsForServer(serverId: string): Promise<Array<{ name: string; description?: string }>>;
  callMcpTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    approvalId?: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }>;
  loadSkill(skillId: string): Promise<SkillLoadResult>;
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
  ): Promise<ApprovalSnapshot | null>;
  getRunBinding?(runId: string): Promise<ApprovalRunBinding | null>;
  recordApprovalExecution(approvalId: string, result: Record<string, unknown>): Promise<void>;
}

export { CAPABILITIES_TOOL_NAMES };
const capabilityNames = new Set<string>(CAPABILITIES_TOOL_NAMES);

export const createCapabilitiesExtension = (host: CapabilitiesHost): Extension => {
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

  const mcpListToolsTool = defineTool({
    name: "mcp_list_tools",
    description: "列出已启用的 MCP 服务及其可用工具。",
    replay: "safe",
    parameters: obj({
      server_id: opt(str({ description: "可选：只查询指定 MCP 服务 ID" })),
    }),
    execute: async (args) => {
      const servers = (await host.listMcpServersInfo()).filter(
        (s) =>
          s.enabled &&
          s.allowedTools !== null &&
          (!args.server_id?.trim() || s.id === args.server_id.trim()),
      );
      if (servers.length === 0) return textResult("当前没有已启用的 MCP 服务。");
      const lines: string[] = [];
      for (const s of servers) {
        try {
          const tools = (await host.listMcpToolsForServer(s.id)).filter((tool) =>
            isMcpToolAllowed(s, tool.name),
          );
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
    replay: "unsafe",
    parameters: obj({
      server_id: str({ description: "MCP 服务 ID" }),
      tool_name: str({ description: "工具名" }),
      arguments_json: opt(str({ description: "JSON 字符串形式的工具参数，默认 {}" })),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      let parsedArgs: Record<string, unknown>;
      try {
        parsedArgs = readMcpArgumentsObject(args.arguments_json);
      } catch {
        return textResult("arguments_json 不是合法 JSON 对象。", true);
      }

      try {
        const res = await host.callMcpTool(
          args.server_id.trim(),
          args.tool_name.trim(),
          parsedArgs,
          approvalId,
          context.abortSignal,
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
        return textResult(
          `MCP 调用未返回成功结果：${message}。外部操作结果可能未知，请先核实再决定是否重试。`,
          true,
        );
      }
    },
  });

  const skillLoadTool = defineTool({
    name: "skill_load",
    description: "按 ID 加载已启用的 Skill 文档。ID 见上下文中的可用 Skills。",
    replay: "safe",
    parameters: obj({ skill_id: str({ description: "Skill ID" }) }),
    execute: async (args) => {
      const result = await host.loadSkill(args.skill_id.trim());
      if (result.status === "disabled") return textResult("Skill 已禁用。", true);
      if (result.status === "missing") return textResult("Skill 不存在。", true);
      return textResult(truncate(result.content_md, 12_000));
    },
  });

  const evaluateMcpApproval = async (call: {
    arguments: JsonObject;
  }): Promise<{
    summary: string;
    riskLevel: RiskLevel;
    editableFields: EditableField[];
    payload: JsonObject;
    scopeDigest: string;
  } | null> => {
    const serverId =
      typeof call.arguments.server_id === "string" ? call.arguments.server_id.trim() : "";
    const toolName =
      typeof call.arguments.tool_name === "string" ? call.arguments.tool_name.trim() : "";
    const servers = await host.listMcpServersInfo();
    const server = servers.find((s) => s.id === serverId);
    if (!server || !isMcpToolAllowed(server, toolName)) throw new Error("MCP 工具未授权。");
    const parsedArgs = readMcpArgumentsObject(call.arguments.arguments_json);
    if (!server.requireApproval) return null;
    const serverName = server.name;
    const scopeDigest = await computeApprovalScopeDigest(
      normalizeMcpApprovalScope(serverId, toolName, parsedArgs),
    );
    return {
      summary: `调用 MCP 工具 ${serverName}/${toolName}`,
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
        server_name: serverName,
        tool_name: toolName,
      },
      scopeDigest,
    };
  };

  const toolHooks = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const isMachine = isMachineApprovalTool(call.name);
      if (!isMachine && !capabilityNames.has(call.name)) return undefined;
      const meta = await readMeta(api, context);
      if (
        !TOOL_SETS[meta.toolSet].includes(call.name) ||
        (meta.source === "memory_import" && !isMemoryImportTool(call.name))
      ) {
        return { block: "当前运行场景未授权此工具。" };
      }
      if (!isMachine && call.name !== "mcp_call") return undefined;
      // Keep the original gate across hibernation and trust changes. A rejection
      // or expiry can settle even when the server or device is no longer online.
      type Gate = Awaited<ReturnType<typeof evaluateMcpApproval>>;
      const key = isMachine ? "machineGate" : "mcpGate";
      let gate = await api.memo<Gate>(key, context);
      if (gate === undefined) {
        try {
          const requested = isMachine
            ? await evaluateMachineApproval(
                host,
                { name: call.name, arguments: call.arguments as JsonObject },
                meta,
              )
            : await evaluateMcpApproval({ arguments: call.arguments as JsonObject });
          gate = await api.memo(key, requested, context);
        } catch (error) {
          return { block: error instanceof Error ? error.message : "无法验证工具授权。" };
        }
      }
      const gatedNodeId =
        gate && typeof gate.payload.node_id === "string" ? gate.payload.node_id : undefined;
      if (isMachine && gate) {
        if (meta.kind !== "task" || !meta.taskId || !meta.runId || !meta.homeId || !gatedNodeId) {
          return { block: "审批缺少必要的任务或设备授权绑定" };
        }
        if (gatedNodeId !== meta.homeId) {
          return { block: "审批目标设备与任务绑定设备不一致" };
        }
      }
      if (!gate) return undefined;

      const approvalId = await api.memo("approvalId", newId("approval"), context);
      const expiresAt = await api.memo("expiresAt", api.now() + 48 * 60 * 60 * 1000, context);
      const state = await api.readSignal(ApprovalSignal, approvalId, context);
      if (state === undefined) {
        const publicPayload = sanitizeApprovalPublicPayload(
          call.name,
          gate.payload as Record<string, unknown>,
        );
        const persistedParams = attachApprovalScopeDigest(publicPayload, gate.scopeDigest);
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
          params: persistedParams,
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
            payload: publicPayload,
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
        state.kind === "expired" || api.now() >= expiresAt
          ? "expired"
          : state.value.approved
            ? "approved"
            : "rejected";
      // 严格区分未编辑 / 合法编辑 / 损坏或违约编辑，避免把损坏的编辑记录吞成“未编辑”并回退原参数。
      const signalEdit =
        state.kind === "expired" || state.value.edited_params_json === undefined
          ? ({ status: "unedited" } as const)
          : parseApprovalEditRecord(state.value.edited_params_json);
      const signalEditError =
        decision !== "approved"
          ? null
          : signalEdit.status === "invalid"
            ? signalEdit.reason
            : signalEdit.status === "edited" && isMachine
              ? "设备审批不支持编辑参数，已拒绝执行。"
              : signalEdit.status === "edited"
                ? (() => {
                    const mcpEdit = resolveMcpEditedArguments(JSON.stringify(signalEdit.params));
                    return mcpEdit.status === "invalid" ? mcpEdit.reason : null;
                  })()
                : null;
      const approval = await host.finalizeApproval(
        approvalId,
        signalEditError ? "rejected" : decision,
        api.now(),
        signalEditError || signalEdit.status !== "edited" ? undefined : signalEdit.params,
      );
      const boundRun =
        meta.kind === "task" && meta.runId && host.getRunBinding
          ? await host.getRunBinding(meta.runId)
          : undefined;
      if (meta.kind === "task" && !isTerminalRunStatus(boundRun?.status)) {
        await host.updateRunStatus(meta.runId, "running", api.now());
        await host.syncTaskParts(meta.taskId);
      }
      if (
        decision === "expired" ||
        approval?.status === "expired" ||
        (approval && approval.expires_at <= api.now())
      ) {
        return { block: "审批已超过 48 小时有效期，未执行高风险操作。" };
      }
      if (signalEditError) {
        return { block: signalEditError };
      }
      // A signal alone cannot override a concurrent cancellation or expiry.
      if (decision !== "approved" || approval?.status !== "approved") {
        return { block: `用户已拒绝此次操作（${call.name}），未执行。` };
      }
      if (!isMachine) {
        const args = call.arguments as JsonObject;
        const serverId = String(args.server_id ?? "").trim();
        const toolName = String(args.tool_name ?? "").trim();
        const mcpCheck = validateMcpApprovalSnapshot(approval, {
          sessionId: meta.sessionId,
          taskId: meta.kind === "task" ? meta.taskId : null,
          runId: meta.runId || null,
          toolTaskId: Number(api.taskId),
          toolName: call.name,
          toolCallId: call.id,
          serverId,
          mcpToolName: toolName,
          ...(boundRun !== undefined ? { boundRun } : {}),
          now: api.now(),
          requireScopeDigest: true,
          requireActiveRun: true,
        });
        if (!mcpCheck.ok) {
          return { block: mcpCheck.reason };
        }
        let originalArgs: Record<string, unknown>;
        try {
          originalArgs = readMcpArgumentsObject(args.arguments_json);
        } catch {
          return { block: "arguments_json 不是合法 JSON 对象。" };
        }
        if (
          !(await matchesApprovedMcpArguments(
            approval.params_json,
            serverId,
            toolName,
            originalArgs,
          ))
        ) {
          return { block: "审批参数与当前 MCP 执行请求不一致，请重新发起审批。" };
        }
        const servers = await host.listMcpServersInfo();
        const server = servers.find((item) => item.id === serverId);
        if (!server || !isMcpToolAllowed(server, toolName)) {
          return { block: "MCP 工具未授权。" };
        }
        const editedResult = resolveMcpEditedArguments(approval.edited_params_json);
        if (editedResult.status === "invalid") {
          return { block: editedResult.reason };
        }
        if (editedResult.status === "edited") {
          return { arguments: { ...args, arguments_json: editedResult.argumentsJson } };
        }
        return undefined;
      }
      const machineEdit = parseApprovalEditRecord(approval.edited_params_json);
      if (machineEdit.status !== "unedited") {
        return { block: "设备审批不支持编辑参数，已拒绝执行。" };
      }
      const bindingCheck = validateMachineApprovalSnapshot(approval, {
        taskId: meta.kind === "task" ? meta.taskId : null,
        runId: meta.runId || null,
        toolTaskId: Number(api.taskId),
        toolName: call.name,
        toolCallId: call.id,
        machineId: meta.homeId,
        ...(boundRun !== undefined ? { boundRun } : {}),
        now: api.now(),
        requireScopeDigest: true,
        requireActiveRun: true,
      });
      if (!bindingCheck.ok) {
        return { block: bindingCheck.reason };
      }
      if (
        !(await matchesApprovedMachineArguments(
          call.name,
          approval.params_json,
          call.arguments as Record<string, unknown>,
          bindingCheck.machineId,
        ))
      ) {
        return { block: "审批参数与当前执行请求不一致，请重新发起审批。" };
      }
      try {
        const nodes = await host.machineNodes();
        if (call.name === "machine_browser") {
          taskBrowser(nodes, meta.homeId, call.arguments, meta.machineRole);
        } else {
          const method = call.name === "machine_exec" ? "exec" : "write";
          taskMachine(
            nodes,
            meta.homeId,
            typeof call.arguments.node_id === "string" ? call.arguments.node_id : undefined,
            method,
            meta.machineRole,
          );
        }
      } catch (error) {
        return { block: error instanceof Error ? error.message : "设备授权或能力已变化。" };
      }
      return undefined;
    },
  });

  return defineExtension({
    name: "shiguang.capabilities",
    tools: [webSearchTool, webFetchTool, mcpListToolsTool, mcpCallToolDef, skillLoadTool],
    hooks: [toolHooks],
  });
};
