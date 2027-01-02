import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  ToolResultEntry,
  type TaskId,
} from "@earendil-works/pi-durable";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPABILITIES_TOOL_NAMES,
  createCapabilitiesExtension,
  type CapabilitiesHost,
  type CapabilityMcpServerInfo,
} from "../src/agent/extensions/capabilities";
import {
  ApprovalSignal,
  ShiguangSessionMetaDoc,
  UserInputEntry,
  type ShiguangSessionMeta,
  type ShiguangUserInputData,
} from "../src/agent/extensions/shared";
import { createMachineExtension, type MachineHost } from "../src/agent/extensions/machine";
import {
  ALL_SHIGUANG_TOOL_NAMES,
  createShiguangExtension,
  createShiguangExtensions,
  type ShiguangHost,
} from "../src/agent/pi-extension";
import { APPROVAL_SCOPE_DIGEST_KEY, type ApprovalRunBinding } from "../src/lib/approval-policy";
import { createShiguangModels, MOCK_MODEL_ID, MOCK_PROVIDER_ID } from "../src/agent/pi-providers";
import { TOOL_SETS } from "../src/agent/profile";
import { getConfigRow } from "../src/durable/repos/settings";
import { loadSkill, parseMcpAllowedTools } from "../src/durable/repos/capabilities";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { callMcpTool } from "../src/services/mcp";
import { searchWeb } from "../src/services/web";

const bindings = env as unknown as Env;

type ScriptedCall = { tool: string; args: JsonObject };

interface FakeApproval {
  id: string;
  sessionId: string;
  taskId: string | null;
  runId: string | null;
  toolTaskId: number;
  authorizedMachineId: string | null;
  toolName: string;
  toolCallId: string;
  paramsJson: string;
  status: "pending" | "approved" | "rejected" | "expired";
  edited_params_json: string | null;
  execution_result: Record<string, unknown> | null;
  expiresAt: number;
}

const createFakeCapabilitiesHost = (
  overrides: Partial<CapabilitiesHost> & {
    servers?: CapabilityMcpServerInfo[];
    serverTools?: Record<string, Array<{ name: string; description?: string }>>;
  } = {},
) => {
  const approvals = new Map<string, FakeApproval>();
  const outbox: unknown[] = [];
  const runStatuses: string[] = [];
  const mcpCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
  const servers: CapabilityMcpServerInfo[] = overrides.servers ?? [
    {
      id: "mcp_restricted",
      name: "Restricted MCP",
      enabled: true,
      requireApproval: true,
      allowedTools: ["read_issue", "create_issue"],
    },
    {
      id: "mcp_auto",
      name: "Auto MCP",
      enabled: true,
      requireApproval: false,
      allowedTools: ["ping", "mutate_once"],
    },
  ];
  const serverTools = overrides.serverTools ?? {
    mcp_restricted: [
      { name: "read_issue", description: "Read issue" },
      { name: "create_issue", description: "Create issue" },
      { name: "delete_repo", description: "Dangerous delete" },
    ],
    mcp_auto: [
      { name: "ping", description: "Ping" },
      { name: "mutate_once", description: "Mutate external resource" },
      { name: "secret_admin", description: "Hidden admin tool" },
    ],
  };

  const host: CapabilitiesHost = {
    listMcpServersInfo: async () => servers,
    listMcpToolsForServer: async (serverId) => serverTools[serverId] ?? [],
    callMcpTool: async (serverId, toolName, args) => {
      mcpCalls.push({ serverId, toolName, args });
      return { text: `ok:${serverId}/${toolName}:${JSON.stringify(args)}`, isError: false };
    },
    searchWeb: async (query) => `search:${query}`,
    fetchPage: async (url) => `page:${url}`,
    loadSkill: async (skillId) => {
      if (skillId === "research-brief") {
        return {
          status: "loaded",
          skill: {
            id: "research-brief",
            name: "深度调研与简报",
            path: "builtin/research-brief.md",
            description: "desc",
            enabled: true,
            source: "builtin",
            updated_at: "2026-12-28T00:00:00.000Z",
          },
          content_md: "# 深度调研与简报\n\n步骤：1. 搜索多源 2. 交叉核验。",
        };
      }
      if (skillId === "vps-ops") {
        return {
          status: "disabled",
          skill: {
            id: "vps-ops",
            name: "个人 VPS 安全运维",
            path: "builtin/vps-ops.md",
            description: "desc",
            enabled: false,
            source: "builtin",
            updated_at: "2026-12-28T00:00:00.000Z",
          },
        };
      }
      return { status: "missing" };
    },
    machineNodes: async () => [],
    createApprovalIfAbsent: async (input) => {
      if (approvals.has(input.id)) return false;
      approvals.set(input.id, {
        id: input.id,
        sessionId: input.sessionId,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        toolTaskId: input.toolTaskId,
        authorizedMachineId: input.authorizedMachineId ?? null,
        toolName: input.toolName,
        toolCallId: input.toolCallId,
        paramsJson: JSON.stringify(input.params),
        status: "pending",
        edited_params_json: null,
        execution_result: null,
        expiresAt: input.expiresAt,
      });
      return true;
    },
    finalizeApproval: async (approvalId, status, _now, edited) => {
      const row = approvals.get(approvalId);
      if (!row) return null;
      if (row.status === "pending") {
        row.status = status;
        row.edited_params_json = edited ? JSON.stringify(edited) : null;
      }
      return {
        id: row.id,
        session_id: row.sessionId,
        task_id: row.taskId,
        run_id: row.runId,
        tool_task_id: row.toolTaskId,
        authorized_machine_id: row.authorizedMachineId,
        tool_name: row.toolName,
        tool_call_id: row.toolCallId,
        action_summary: "summary",
        risk_level: "high",
        params_json: row.paramsJson,
        editable_fields_json: "[]",
        edited_params_json: row.edited_params_json,
        execution_result_json: row.execution_result ? JSON.stringify(row.execution_result) : null,
        status: row.status,
        expires_at: row.expiresAt,
        created_at: 0,
        resolved_at: 1,
      };
    },
    recordApprovalExecution: async (approvalId, result) => {
      const row = approvals.get(approvalId);
      if (row) row.execution_result = result;
    },
    postOutboxMessage: async (input) => {
      outbox.push(input);
      return {
        id: `out_${outbox.length}`,
        target_channel: input.channel,
        channel: input.sourceChannel ?? "web",
        parts: input.parts,
        notified: input.notified,
        dispatch_status: "pending",
        lineage: input.lineage,
        created_at: "2026-12-28T00:00:00.000Z",
      };
    },
    updateRunStatus: async (_runId, status) => {
      runStatuses.push(status);
    },
    syncTaskParts: async () => undefined,
    ...overrides,
  };

  return { host, approvals, outbox, runStatuses, mcpCalls, servers };
};

// A DO instance closes its connection while its backing store survives eviction.
class PersistentMemoryStorage extends MemoryStorage {
  override async close() {}
}

const openHarnessWithCapabilities = async (options: {
  storage?: MemoryStorage;
  host: CapabilitiesHost & Partial<ShiguangHost>;
  clock?: () => number;
  includeMachine?: boolean;
}) => {
  const storage = options.storage ?? new MemoryStorage();
  const registry = createRegistry();
  registry.install(createCapabilitiesExtension(options.host));
  if (options.includeMachine) {
    const tools = createMachineExtension(options.host as unknown as MachineHost).tools!;
    registry.install(
      defineExtension({
        name: "test.machine",
        tools: tools.filter((tool) =>
          ["machine_exec", "machine_write", "machine_browser"].includes(tool.name),
        ),
      }),
    );
  }
  const harness = await Harness.open(
    storage,
    {
      models: createShiguangModels(bindings),
      registry,
      settings: () => ({ toolExecution: "sequential" }),
      ...(options.clock ? { now: options.clock } : {}),
    },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  return { storage, harness };
};

const submitTurn = async (
  harness: Harness,
  tools: ScriptedCall[],
  metaPatch: Partial<ShiguangSessionMeta> = {},
) => {
  const metaDefaults: Partial<ShiguangSessionMeta> = {
    kind: "task",
    sessionId: "task_1",
    taskId: "task_1",
    runId: "run_1",
    channel: "task:task_1",
    targetChannel: "web",
    sourceChannel: "web",
    toolSet: "task",
  };
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID } },
      init: async (tx, convId) => {
        const meta = await tx.doc(ShiguangSessionMetaDoc, convId);
        Object.assign(meta, metaDefaults, metaPatch);
      },
    },
    BACKGROUND_CONTEXT,
  );
  const inputData: ShiguangUserInputData = {
    message_id: "msg_1",
    channel: "web",
    display: "run capability",
    turn_id: "turn_1",
    trigger_type: "user_message",
    trigger_source: "chat",
    origin_message_id: null,
    source_moment_ids: [],
    source_artifact_refs: [],
    created_at: Date.now(),
  };
  await conv.submit(
    {
      type: "input",
      requestId: "req_1",
      content: `[mock]${JSON.stringify({ tools })}`,
      entry: {
        kind: UserInputEntry.kind,
        data: copyJson(inputData, { omitUndefinedProperties: true }),
      },
    },
    BACKGROUND_CONTEXT,
  );
  return conv;
};

const waitForToolResults = async (
  harness: Harness,
  convId: Parameters<Harness["conversation"]>[0],
) => {
  const conv = await harness.conversation(convId, BACKGROUND_CONTEXT);
  if (!conv) throw new Error("conversation missing");
  const results: Array<{ name: string; text: string; isError: boolean }> = [];
  await vi.waitFor(
    async () => {
      expect(harness.wake().active).toBe(false);
      const page = await conv.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
      results.length = 0;
      for (const item of page.items) {
        if (ToolResultEntry.is(item)) {
          const msg = item.model?.[0] as
            | {
                toolName: string;
                content: Array<{ type: string; text?: string }>;
                isError: boolean;
              }
            | undefined;
          if (msg) {
            results.push({
              name: msg.toolName,
              text: msg.content.map((c) => c.text ?? "").join("\n"),
              isError: Boolean(msg.isError),
            });
          }
        }
      }
    },
    { timeout: 5_000 },
  );
  return results;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Capabilities Pi Durable Extension (#35)", () => {
  it("declares web, MCP, skill_load, and marks mcp_call unsafe for replay", () => {
    const { host } = createFakeCapabilitiesHost();
    const ext = createCapabilitiesExtension(host);

    expect(ext.name).toBe("shiguang.capabilities");
    expect((ext.tools ?? []).map((t) => t.name)).toEqual([...CAPABILITIES_TOOL_NAMES]);
    expect(CAPABILITIES_TOOL_NAMES).toEqual([
      "web_search",
      "web_fetch",
      "mcp_list_tools",
      "mcp_call",
      "skill_load",
    ]);

    const byName = new Map((ext.tools ?? []).map((t) => [t.name, t]));
    expect(byName.get("web_search")?.replay).toBe("safe");
    expect(byName.get("web_fetch")?.replay).toBe("safe");
    expect(byName.get("mcp_list_tools")?.replay).toBe("safe");
    expect(byName.get("skill_load")?.replay).toBe("safe");
    expect(byName.get("mcp_call")?.replay).not.toBe("safe");

    expect(TOOL_SETS.channel_root).toContain("skill_load");
    expect(TOOL_SETS.task).toContain("skill_load");
    expect(TOOL_SETS.dreaming).not.toContain("skill_load");
    expect(TOOL_SETS.dreaming).not.toContain("mcp_call");
    expect(TOOL_SETS.dreaming).not.toContain("web_search");

    const extensions = createShiguangExtensions(host as unknown as ShiguangHost);
    expect(extensions.some((item) => item.name === "shiguang.capabilities")).toBe(true);
    const composed = createShiguangExtension(host as unknown as ShiguangHost);
    expect((composed.tools ?? []).map((t) => t.name)).toEqual([...ALL_SHIGUANG_TOOL_NAMES]);
  });

  it("enforces allowed_tools identically in discovery (mcp_list_tools) and execution (mcp_call)", async () => {
    const { host, approvals, mcpCalls, servers } = createFakeCapabilitiesHost();
    servers.push({
      id: "disabled",
      name: "Disabled",
      enabled: false,
      requireApproval: false,
      allowedTools: [],
    });
    const { harness } = await openHarnessWithCapabilities({
      host,
    });
    const conv = await submitTurn(harness, [
      { tool: "mcp_list_tools", args: {} },
      {
        tool: "mcp_call",
        args: { server_id: "mcp_restricted", tool_name: "delete_repo" },
      },
      {
        tool: "mcp_call",
        args: { server_id: "mcp_auto", tool_name: "secret_admin" },
      },
      {
        tool: "mcp_call",
        args: { server_id: "mcp_auto", tool_name: "ping" },
      },
      { tool: "mcp_call", args: { server_id: "disabled", tool_name: "ping" } },
      { tool: "mcp_call", args: { server_id: "missing", tool_name: "ping" } },
      {
        tool: "mcp_call",
        args: { server_id: "mcp_auto", tool_name: "ping", arguments_json: "[]" },
      },
    ]);
    const results = await waitForToolResults(harness, conv.id);

    const listRes = results.find((r) => r.name === "mcp_list_tools")!;
    expect(listRes.isError).toBe(false);
    expect(listRes.text).toContain("read_issue");
    expect(listRes.text).toContain("create_issue");
    expect(listRes.text).not.toContain("delete_repo");
    expect(listRes.text).toContain("ping");
    expect(listRes.text).not.toContain("secret_admin");

    const callResults = results.filter((r) => r.name === "mcp_call");
    expect(callResults[0]?.isError).toBe(true);
    expect(callResults[0]?.text).toContain("未授权");
    expect(callResults[1]?.isError).toBe(true);
    expect(callResults[1]?.text).toContain("未授权");
    expect(callResults[2]?.isError).toBe(false);
    expect(callResults[2]?.text).toContain("ok:mcp_auto/ping");
    expect(callResults.slice(3).map((result) => result.isError)).toEqual([true, true, true]);
    expect(listRes.text).not.toContain("Disabled");

    // Unauthorized calls must neither park for approval nor invoke the MCP server.
    expect(approvals.size).toBe(0);
    expect(mcpCalls).toEqual([{ serverId: "mcp_auto", toolName: "ping", args: {} }]);
    await harness.close(BACKGROUND_CONTEXT);
  });

  it.each([{ kind: "dreaming", toolSet: "dreaming" }, { source: "memory_import" }] as const)(
    "rejects capability calls outside authorized profiles ($kind $source)",
    async (profile) => {
      const searchWeb = vi.fn(async () => "unexpected");
      const { host, approvals, mcpCalls } = createFakeCapabilitiesHost({ searchWeb });
      const { harness } = await openHarnessWithCapabilities({ host });
      const conv = await submitTurn(
        harness,
        [
          { tool: "web_search", args: { query: "private" } },
          { tool: "skill_load", args: { skill_id: "research-brief" } },
          { tool: "mcp_call", args: { server_id: "mcp_restricted", tool_name: "create_issue" } },
        ],
        profile,
      );
      const results = await waitForToolResults(harness, conv.id);
      expect(results.map((result) => result.isError)).toEqual([true, true, true]);
      expect(searchWeb).not.toHaveBeenCalled();
      expect(approvals.size).toBe(0);
      expect(mcpCalls).toEqual([]);
      await harness.close(BACKGROUND_CONTEXT);
    },
  );

  it("loads enabled skills via skill_load and rejects disabled or missing skills", async () => {
    const { host } = createFakeCapabilitiesHost();
    const { harness } = await openHarnessWithCapabilities({
      host,
    });
    const conv = await submitTurn(harness, [
      { tool: "skill_load", args: { skill_id: "research-brief" } },
      { tool: "skill_load", args: { skill_id: "vps-ops" } },
      { tool: "skill_load", args: { skill_id: "nonexistent" } },
    ]);
    const results = await waitForToolResults(harness, conv.id);

    expect(results[0]?.isError).toBe(false);
    expect(results[0]?.text).toContain("步骤：1. 搜索多源");
    expect(results[1]?.isError).toBe(true);
    expect(results[1]?.text).toContain("禁用");
    expect(results[2]?.isError).toBe(true);
    expect(results[2]?.text).toContain("不存在");
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("does not replay mcp_call when external server executed mutation and response was lost", async () => {
    const remoteMutations: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      remoteMutations.push(request.params);
      // The receiver committed the mutation. The response never reached the worker.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("response lost")), {
          once: true,
        });
      });
    });
    const { host } = createFakeCapabilitiesHost({
      callMcpTool: (id, name, args, _approvalId, signal) =>
        callMcpTool(
          {
            id,
            name: "Receiver",
            url: "https://mcp.example.test",
            transport: "streamable_http",
          },
          name,
          args,
          signal,
        ),
    });
    const storage = new PersistentMemoryStorage();
    const first = await openHarnessWithCapabilities({
      storage,
      host,
    });
    const conv = await submitTurn(first.harness, [
      {
        tool: "mcp_call",
        args: {
          server_id: "mcp_auto",
          tool_name: "mutate_once",
          arguments_json: '{"id":"item-1"}',
        },
      },
    ]);
    await vi.waitFor(() => expect(remoteMutations).toHaveLength(1));
    await first.harness.close(BACKGROUND_CONTEXT);

    // Simulate DO restart / resume against the same durable storage.
    const second = await openHarnessWithCapabilities({
      storage,
      host,
    });
    const results = await waitForToolResults(second.harness, conv.id);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.text).toContain("interrupted");
    expect(remoteMutations).toEqual([{ name: "mutate_once", arguments: { id: "item-1" } }]);
    await second.harness.close(BACKGROUND_CONTEXT);
  });

  it.each(["valid", "unexpected_field"] as const)(
    "checks restricted MCP approval edits across DO hibernation and duplicate signals (%s)",
    async (mode) => {
      const { host, approvals, mcpCalls, outbox, servers } = createFakeCapabilitiesHost();
      const storage = new PersistentMemoryStorage();
      const first = await openHarnessWithCapabilities({
        storage,
        host,
      });
      const conv = await submitTurn(first.harness, [
        {
          tool: "mcp_call",
          args: {
            server_id: " mcp_restricted ",
            tool_name: " create_issue ",
            arguments_json: '{"title":"old"}',
          },
        },
      ]);

      await vi.waitFor(() => {
        expect(approvals.size).toBe(1);
      });
      const approval = [...approvals.values()][0]!;
      expect(approval.status).toBe("pending");
      expect(mcpCalls).toHaveLength(0);
      expect(outbox.length).toBeGreaterThanOrEqual(1);

      // Changing the policy cannot release an already parked operation.
      servers[0]!.requireApproval = false;
      await first.harness.close(BACKGROUND_CONTEXT);

      const second = await openHarnessWithCapabilities({
        storage,
        host,
      });
      expect(mcpCalls).toHaveLength(0);
      const sig1 = await second.harness.signal(
        approval.toolTaskId as TaskId,
        ApprovalSignal,
        approval.id,
        {
          approved: true,
          edited_params_json: JSON.stringify({
            arguments_json: '{"title":"edited"}',
            ...(mode === "unexpected_field" ? { tool_name: "delete_repo" } : {}),
          }),
        },
        BACKGROUND_CONTEXT,
      );
      const sig2 = await second.harness.signal(
        approval.toolTaskId as TaskId,
        ApprovalSignal,
        approval.id,
        {
          approved: true,
          edited_params_json: JSON.stringify({ arguments_json: '{"title":"duplicate"}' }),
        },
        BACKGROUND_CONTEXT,
      );
      expect(sig1).toBe("delivered");
      expect(sig2).not.toBe("delivered");

      const results = await waitForToolResults(second.harness, conv.id);
      if (mode === "unexpected_field") {
        expect(results[0]?.isError).toBe(true);
        expect(mcpCalls).toEqual([]);
        expect(approvals.get(approval.id)?.status).toBe("rejected");
        await second.harness.close(BACKGROUND_CONTEXT);
        return;
      }
      expect(results[0]?.isError).toBe(false);
      expect(mcpCalls).toEqual([
        { serverId: "mcp_restricted", toolName: "create_issue", args: { title: "edited" } },
      ]);
      expect(approvals.get(approval.id)?.status).toBe("approved");
      expect(approvals.get(approval.id)?.execution_result).toMatchObject({ ok: true });
      await second.harness.close(BACKGROUND_CONTEXT);
    },
  );

  it("blocks execution when restricted MCP approval is rejected or expires", async () => {
    for (const mode of ["reject", "expire"] as const) {
      let now = Date.UTC(2026, 11, 28, 12, 0, 0);
      const { host, approvals, mcpCalls } = createFakeCapabilitiesHost();
      const { harness } = await openHarnessWithCapabilities({
        host,
        clock: () => now,
      });
      const conv = await submitTurn(harness, [
        {
          tool: "mcp_call",
          args: { server_id: "mcp_restricted", tool_name: "create_issue" },
        },
      ]);
      await vi.waitFor(() => {
        expect(approvals.size).toBe(1);
      });
      const approval = [...approvals.values()][0]!;

      if (mode === "reject") {
        const res = await harness.signal(
          approval.toolTaskId as TaskId,
          ApprovalSignal,
          approval.id,
          { approved: false },
          BACKGROUND_CONTEXT,
        );
        expect(res).toBe("delivered");
      } else {
        now = approval.expiresAt + 1_000;
        harness.resume();
      }

      const results = await waitForToolResults(harness, conv.id);
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.text).toContain(mode === "reject" ? "拒绝" : "48 小时");
      expect(mcpCalls).toHaveLength(0);
      expect(approvals.get(approval.id)?.status).toBe(mode === "reject" ? "rejected" : "expired");
      await harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("re-checks allowlist when tool is revoked while approval is parked", async () => {
    const { host, approvals, mcpCalls, servers } = createFakeCapabilitiesHost();
    const { harness } = await openHarnessWithCapabilities({
      host,
    });
    const conv = await submitTurn(harness, [
      {
        tool: "mcp_call",
        args: { server_id: "mcp_restricted", tool_name: "create_issue" },
      },
    ]);
    await vi.waitFor(() => {
      expect(approvals.size).toBe(1);
    });
    const approval = [...approvals.values()][0]!;

    // Revoke create_issue from allowlist before approval resumes.
    servers[0]!.allowedTools = ["read_issue"];

    const res = await harness.signal(
      approval.toolTaskId as TaskId,
      ApprovalSignal,
      approval.id,
      { approved: true },
      BACKGROUND_CONTEXT,
    );
    expect(res).toBe("delivered");

    const results = await waitForToolResults(harness, conv.id);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.text).toContain("未授权");
    expect(mcpCalls).toHaveLength(0);
    await harness.close(BACKGROUND_CONTEXT);
  });

  it.each(["approve", "reject", "expire"] as const)(
    "resumes a confirm-mode device after %s and applies only the first signal",
    async (decision) => {
      let now = Date.now();
      const machineExec = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        stdout: "completed",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      }));
      const { host, approvals } = createFakeCapabilitiesHost({
        machineNodes: async () => [
          {
            id: "server_a",
            name: "Server",
            role: "server",
            enabled: true,
            trust_mode: "confirm_high_risk",
            status: "online",
            capabilities: ["exec"],
            has_token: true,
            masked_token: null,
            workspace_root: "workspace",
            hostname: null,
            platform: null,
            node_version: null,
            uptime_sec: null,
            disk_free_mb: null,
            last_heartbeat_at: null,
            created_at: "",
            updated_at: "",
          },
        ],
      });
      const options = {
        host: { ...host, machineExec },
        includeMachine: true,
        clock: () => now,
        storage: new PersistentMemoryStorage(),
      };
      const first = await openHarnessWithCapabilities({
        ...options,
      });
      const conv = await submitTurn(
        first.harness,
        [
          {
            tool: "machine_exec",
            args: {
              node_id: "server_a",
              command: "systemctl restart demo",
            },
          },
        ],
        { homeId: "server_a", machineRole: "server" },
      );
      await vi.waitFor(() => expect(approvals.size).toBe(1));
      const approval = [...approvals.values()][0]!;
      expect(machineExec).not.toHaveBeenCalled();
      await first.harness.close(BACKGROUND_CONTEXT);
      if (decision === "expire") now = approval.expiresAt + 1;
      const second = await openHarnessWithCapabilities({
        ...options,
      });
      if (decision !== "expire") {
        const signal = (approved: boolean) =>
          second.harness.signal(
            approval.toolTaskId as TaskId,
            ApprovalSignal,
            approval.id,
            { approved },
            BACKGROUND_CONTEXT,
          );
        expect(await signal(decision === "approve")).toBe("delivered");
        expect(await signal(decision !== "approve")).not.toBe("delivered");
      }
      const results = await waitForToolResults(second.harness, conv.id);
      expect(results[0]?.isError).toBe(decision !== "approve");
      expect(machineExec).toHaveBeenCalledTimes(decision === "approve" ? 1 : 0);
      expect(approval.status).toBe(
        { approve: "approved", reject: "rejected", expire: "expired" }[decision],
      );
      await second.harness.close(BACKGROUND_CONTEXT);
    },
  );

  it.each(["missing_device", "mismatch_args"] as const)(
    "blocks machine_exec on resume when the finalized approval snapshot has %s",
    async (defect) => {
      const machineExec = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        stdout: "completed",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      }));
      const { host, approvals } = createFakeCapabilitiesHost({
        machineNodes: async () => [
          {
            id: "server_a",
            name: "Server",
            role: "server",
            enabled: true,
            trust_mode: "confirm_high_risk",
            status: "online",
            capabilities: ["exec"],
            has_token: true,
            masked_token: null,
            workspace_root: "workspace",
            hostname: null,
            platform: null,
            node_version: null,
            uptime_sec: null,
            disk_free_mb: null,
            last_heartbeat_at: null,
            created_at: "",
            updated_at: "",
          },
        ],
      });
      const { harness } = await openHarnessWithCapabilities({
        host: { ...host, machineExec },
        includeMachine: true,
      });
      const conv = await submitTurn(
        harness,
        [
          {
            tool: "machine_exec",
            args: { node_id: "server_a", command: "systemctl restart demo" },
          },
        ],
        { homeId: "server_a", machineRole: "server" },
      );
      await vi.waitFor(() => expect(approvals.size).toBe(1));
      const approval = [...approvals.values()][0]!;
      if (defect === "missing_device") {
        approval.authorizedMachineId = null;
      } else {
        approval.paramsJson = JSON.stringify({
          node_id: "server_a",
          command: "echo different",
          cwd: ".",
        });
      }
      expect(
        await harness.signal(
          approval.toolTaskId as TaskId,
          ApprovalSignal,
          approval.id,
          { approved: true },
          BACKGROUND_CONTEXT,
        ),
      ).toBe("delivered");
      const results = await waitForToolResults(harness, conv.id);
      expect(results[0]?.isError).toBe(true);
      expect(machineExec).not.toHaveBeenCalled();
      await harness.close(BACKGROUND_CONTEXT);
    },
  );

  it.each(["machine_exec", "machine_write", "machine_browser", "mcp_call"] as const)(
    "blocks %s on resume when digest, run binding, toolTaskId, or expiry mismatches and keeps sensitive params out of cards",
    async (toolName) => {
      const secretWrite = "SECRET_WRITE_BODY_XYZ";
      const secretUrl = "https://private.example.test/secret-path";
      const secretRef = "secret-dom-ref-42";
      const secretText = "secret-fill-value-42";
      const makeNode = (caps: Array<"exec" | "write" | "browser">) => ({
        id: "server_a",
        name: "Server",
        role: "server" as const,
        enabled: true,
        trust_mode: "confirm_high_risk" as const,
        status: "online" as const,
        capabilities: caps,
        has_token: true,
        masked_token: null,
        workspace_root: "workspace",
        hostname: null,
        platform: null,
        node_version: null,
        uptime_sec: null,
        disk_free_mb: null,
        last_heartbeat_at: null,
        created_at: "",
        updated_at: "",
      });
      const callArgs: JsonObject =
        toolName === "machine_exec"
          ? { node_id: "server_a", command: "systemctl restart demo", cwd: "app", timeout_ms: 5000 }
          : toolName === "machine_write"
            ? { node_id: "server_a", path: "deploy.sh", content: secretWrite, append: false }
            : toolName === "machine_browser"
              ? {
                  node_id: "server_a",
                  action: "fill",
                  spaceId: 2,
                  name: "form-a",
                  url: undefined as unknown as string,
                  ref: secretRef,
                  text: secretText,
                }
              : {
                  server_id: "mcp_restricted",
                  tool_name: "create_issue",
                  arguments_json: '{"b":2,"a":1}',
                };
      if (toolName === "machine_browser") {
        delete callArgs.url;
      }

      const runCases: Array<
        | "match"
        | "missing_digest"
        | "bad_digest"
        | "bad_tool_task"
        | "expired"
        | "cancelled_run"
        | "bad_run_machine"
      > = [
        "match",
        "missing_digest",
        "bad_digest",
        "bad_tool_task",
        "expired",
        "cancelled_run",
        "bad_run_machine",
      ];

      for (const mode of runCases) {
        if (mode === "bad_run_machine" && toolName === "mcp_call") continue;
        let runBinding: ApprovalRunBinding | null = {
          task_id: "task_1",
          authorized_machine_id: toolName === "mcp_call" ? null : "server_a",
          status: "waiting",
        };
        const machineExec = vi.fn(async () => ({
          exitCode: 0,
          signal: null,
          stdout: "ok",
          stderr: "",
          durationMs: 1,
          timedOut: false,
          truncated: false,
        }));
        const machineWrite = vi.fn(async () => ({ path: "deploy.sh", bytesWritten: 5 }));
        const machineBrowser = vi.fn(async () => ({ text: "filled" }));
        const now = Date.UTC(2026, 11, 28, 12, 0, 0);
        const { host, approvals, outbox, mcpCalls } = createFakeCapabilitiesHost({
          machineNodes: async () => [makeNode(["exec", "write", "browser"])],
          getRunBinding: async () => runBinding,
        });
        const { harness } = await openHarnessWithCapabilities({
          host: { ...host, machineExec, machineWrite, machineBrowser },
          includeMachine: true,
          clock: () => now,
        });
        const conv = await submitTurn(
          harness,
          [{ tool: toolName, args: callArgs }],
          toolName === "mcp_call" ? {} : { homeId: "server_a", machineRole: "server" },
        );
        await vi.waitFor(() => expect(approvals.size).toBe(1));
        const approval = [...approvals.values()][0]!;

        // Public Outbox card must never leak sensitive payloads or internal scope digest.
        const outboxText = JSON.stringify(outbox);
        expect(outboxText).not.toContain(APPROVAL_SCOPE_DIGEST_KEY);
        if (toolName === "machine_write") {
          expect(outboxText).not.toContain(secretWrite);
          const part = (outbox[0] as { parts: Array<Record<string, unknown>> }).parts[0]!;
          expect(part.editable_fields).toEqual([]);
        }
        if (toolName === "machine_browser") {
          expect(outboxText).not.toContain(secretUrl);
          expect(outboxText).not.toContain(secretRef);
          expect(outboxText).not.toContain(secretText);
          const part = (outbox[0] as { parts: Array<Record<string, unknown>> }).parts[0]!;
          expect(part.editable_fields).toEqual([]);
        }
        if (toolName === "mcp_call") {
          const approvalPart = (
            outbox[0] as {
              parts: Array<{
                payload?: Record<string, unknown>;
                editable_fields?: Array<{ key: string; type: string; value: string }>;
              }>;
            }
          ).parts[0];
          expect(approvalPart?.payload).toEqual({
            server_id: "mcp_restricted",
            server_name: "Restricted MCP",
            tool_name: "create_issue",
          });
          expect(approvalPart?.editable_fields).toEqual([
            {
              key: "arguments_json",
              label: "参数 JSON",
              type: "textarea",
              value: '{"b":2,"a":1}',
            },
          ]);
        }

        const parsed = JSON.parse(approval.paramsJson) as Record<string, unknown>;
        if (mode === "missing_digest") {
          delete parsed[APPROVAL_SCOPE_DIGEST_KEY];
          approval.paramsJson = JSON.stringify(parsed);
        } else if (mode === "bad_digest") {
          parsed[APPROVAL_SCOPE_DIGEST_KEY] = "0".repeat(64);
          approval.paramsJson = JSON.stringify(parsed);
        } else if (mode === "bad_tool_task") {
          approval.toolTaskId = approval.toolTaskId + 1000;
        } else if (mode === "expired") {
          approval.expiresAt = now - 1;
        } else if (mode === "cancelled_run") {
          runBinding = {
            task_id: "task_1",
            authorized_machine_id: toolName === "mcp_call" ? null : "server_a",
            status: "cancelled",
          };
        } else if (mode === "bad_run_machine") {
          runBinding = {
            task_id: "task_1",
            authorized_machine_id: "other_node",
            status: "waiting",
          };
        }

        expect(
          await harness.signal(
            (mode === "bad_tool_task" ? approval.toolTaskId - 1000 : approval.toolTaskId) as TaskId,
            ApprovalSignal,
            approval.id,
            { approved: true },
            BACKGROUND_CONTEXT,
          ),
        ).toBe("delivered");
        const results = await waitForToolResults(harness, conv.id);
        const totalCalls =
          machineExec.mock.calls.length +
          machineWrite.mock.calls.length +
          machineBrowser.mock.calls.length +
          mcpCalls.length;
        if (mode === "match") {
          expect(results[0]?.isError).toBe(false);
          expect(totalCalls).toBe(1);
        } else {
          expect(results[0]?.isError).toBe(true);
          expect(totalCalls).toBe(0);
        }
        await harness.close(BACKGROUND_CONTEXT);
      }
    },
  );

  it("blocks an unapproved high-risk machine_exec immediately after trust mode tightens", async () => {
    let trustMode: "autonomous" | "confirm_high_risk" = "autonomous";
    const machineExec = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: "completed",
      stderr: "",
      durationMs: 1,
      timedOut: false,
      truncated: false,
    }));
    const { host, approvals } = createFakeCapabilitiesHost({
      machineNodes: async () => [
        {
          id: "server_a",
          name: "Server",
          role: "server",
          enabled: true,
          trust_mode: trustMode,
          status: "online",
          capabilities: ["exec"],
          has_token: true,
          masked_token: null,
          workspace_root: "workspace",
          hostname: null,
          platform: null,
          node_version: null,
          uptime_sec: null,
          disk_free_mb: null,
          last_heartbeat_at: null,
          created_at: "",
          updated_at: "",
        },
      ],
    });
    const firstNodes = host.machineNodes;
    let reads = 0;
    const { harness } = await openHarnessWithCapabilities({
      host: {
        ...host,
        machineNodes: async () => {
          reads += 1;
          // Gate evaluation sees autonomous; immediately before execution it tightens.
          if (reads >= 2) trustMode = "confirm_high_risk";
          return firstNodes();
        },
        machineExec,
      },
      includeMachine: true,
    });
    const conv = await submitTurn(
      harness,
      [{ tool: "machine_exec", args: { node_id: "server_a", command: "systemctl restart demo" } }],
      { homeId: "server_a", machineRole: "server" },
    );
    const results = await waitForToolResults(harness, conv.id);
    expect(approvals.size).toBe(0);
    expect(results[0]?.isError).toBe(true);
    expect(machineExec).not.toHaveBeenCalled();
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("uses stored MCP restrictions and skill toggles in a real UserHub task", async () => {
    await reset();
    const loginRes = await app.request(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
      },
      bindings,
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const createMcp = await app.request(
      "/api/settings/capabilities/mcp",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Scoped MCP",
          url: "https://mcp.example.test/scoped",
          transport: "streamable_http",
          enabled: true,
          require_approval: false,
          allowed_tools: ["read_only_tool"],
        }),
      },
      bindings,
    );
    expect(createMcp.status).toBe(201);
    const mcp = await createMcp.json<{ id: string }>();

    const seenMethods: string[] = [];
    const searches: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("mcp.example.test/scoped")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method?: string;
          params?: { name?: string };
        };
        seenMethods.push(`${body.method}:${body.params?.name ?? ""}`);
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                tools: [
                  { name: "read_only_tool", description: "Allowed" },
                  { name: "dangerous_tool", description: "Blocked" },
                ],
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: "executed" }] },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.tavily.com/search")) {
        searches.push(JSON.parse(String(init?.body)).query);
        return new Response(
          JSON.stringify({
            results: [{ title: "Controlled Hit", url: "https://example.test", content: "ok" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const request = (path: string, method: string, body?: unknown) =>
      app.request(
        path,
        {
          method,
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        bindings,
      );
    expect(
      (
        await request("/api/settings/capabilities/search", "PUT", {
          enabled: true,
          api_key: "controlled-search-key",
        })
      ).status,
    ).toBe(200);
    const hub = getHub(bindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const loaded = await loadSkill(db, { getConfigRow }, "research-brief", Date.now());
      expect(loaded.status).toBe("loaded");
      if (loaded.status === "loaded") expect(loaded.content_md).toContain("深度调研");
      expect(await searchWeb(db, bindings, "controlled query")).toContain("Controlled Hit");
    });
    expect(
      (
        await request("/api/settings/capabilities/skills/research-brief", "PATCH", {
          enabled: false,
        })
      ).status,
    ).toBe(200);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      expect((await loadSkill(db, { getConfigRow }, "research-brief", Date.now())).status).toBe(
        "disabled",
      );
    });
    const steps = [
      { tool: "mcp_list_tools", args: { server_id: mcp.id } },
      { tool: "mcp_call", args: { server_id: mcp.id, tool_name: "dangerous_tool" } },
      { tool: "mcp_call", args: { server_id: mcp.id, tool_name: "read_only_tool" } },
      { tool: "web_search", args: { query: "controlled query" } },
    ];
    const taskRes = await request("/api/tasks", "POST", {
      kind: "one_off",
      title: "能力授权",
      prompt: `[mock]${JSON.stringify({ tools: steps })}`,
    });
    expect(taskRes.status).toBe(201);
    const task = await taskRes.json<{ id: string }>();
    await vi.waitFor(
      async () => {
        const detail = await (
          await request(`/api/tasks/${task.id}`, "GET")
        ).json<{ task: { status: string } }>();
        expect(detail.task.status).toBe("done");
      },
      { timeout: 10_000 },
    );
    expect(seenMethods).toEqual(["tools/list:", "tools/call:read_only_tool"]);
    expect(searches).toEqual(["controlled query", "controlled query"]);
  });

  it("fails closed on unreadable or contract-violating approval edits across signal and resume (never falling back)", async () => {
    const malformedEdits = [
      "{corrupt json",
      "",
      "   ",
      "[]",
      "null",
      "{}",
      JSON.stringify({ tool_name: "delete_repo" }),
      JSON.stringify({ arguments_json: 123 }),
      JSON.stringify({ arguments_json: "   " }),
      JSON.stringify({ arguments_json: "[]" }),
    ];

    // 1. Corrupt signal edits on mcp_call must finalize as rejected and invoke zero MCP calls.
    for (const badEdit of malformedEdits) {
      const { host, approvals, mcpCalls } = createFakeCapabilitiesHost();
      const { harness } = await openHarnessWithCapabilities({ host });
      const conv = await submitTurn(harness, [
        {
          tool: "mcp_call",
          args: {
            server_id: "mcp_restricted",
            tool_name: "create_issue",
            arguments_json: '{"title":"original"}',
          },
        },
      ]);
      await vi.waitFor(() => expect(approvals.size).toBe(1));
      const approval = [...approvals.values()][0]!;

      expect(
        await harness.signal(
          approval.toolTaskId as TaskId,
          ApprovalSignal,
          approval.id,
          { approved: true, edited_params_json: badEdit },
          BACKGROUND_CONTEXT,
        ),
      ).toBe("delivered");

      const results = await waitForToolResults(harness, conv.id);
      expect(results[0]?.isError).toBe(true);
      expect(mcpCalls).toEqual([]);
      expect(approvals.get(approval.id)?.status).toBe("rejected");
      await harness.close(BACKGROUND_CONTEXT);
    }

    // 2. Corrupt persisted edited_params_json returned by finalizeApproval must also fail closed on resume.
    for (const badEdit of ["{corrupt", "   ", "[]", "{}", JSON.stringify({ arguments_json: 42 })]) {
      const { host, approvals, mcpCalls } = createFakeCapabilitiesHost({
        finalizeApproval: async (approvalId, _status) => {
          const row = approvals.get(approvalId);
          if (!row) return null;
          row.status = "approved";
          row.edited_params_json = badEdit;
          return {
            id: row.id,
            session_id: row.sessionId,
            task_id: row.taskId,
            run_id: row.runId,
            tool_task_id: row.toolTaskId,
            authorized_machine_id: row.authorizedMachineId,
            tool_name: row.toolName,
            tool_call_id: row.toolCallId,
            params_json: row.paramsJson,
            edited_params_json: badEdit,
            status: "approved",
            expires_at: row.expiresAt,
          };
        },
      });
      const { harness } = await openHarnessWithCapabilities({ host });
      const conv = await submitTurn(harness, [
        {
          tool: "mcp_call",
          args: {
            server_id: "mcp_restricted",
            tool_name: "create_issue",
            arguments_json: '{"title":"original"}',
          },
        },
      ]);
      await vi.waitFor(() => expect(approvals.size).toBe(1));
      const approval = [...approvals.values()][0]!;

      expect(
        await harness.signal(
          approval.toolTaskId as TaskId,
          ApprovalSignal,
          approval.id,
          { approved: true },
          BACKGROUND_CONTEXT,
        ),
      ).toBe("delivered");

      const results = await waitForToolResults(harness, conv.id);
      expect(results[0]?.isError).toBe(true);
      expect(mcpCalls).toEqual([]);
      await harness.close(BACKGROUND_CONTEXT);
    }

    // 3. Any edit marker on machine_exec (valid object or corrupt string) must fail closed.
    for (const unexpectedEdit of ['{"command":"echo hijacked"}', "{corrupt", "   "]) {
      const machineExec = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        stdout: "ok",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      }));
      const { host, approvals } = createFakeCapabilitiesHost({
        machineNodes: async () => [
          {
            id: "server_a",
            name: "Server",
            role: "server",
            enabled: true,
            trust_mode: "confirm_high_risk",
            status: "online",
            capabilities: ["exec"],
            has_token: true,
            masked_token: null,
            workspace_root: "workspace",
            hostname: null,
            platform: null,
            node_version: null,
            uptime_sec: null,
            disk_free_mb: null,
            last_heartbeat_at: null,
            created_at: "",
            updated_at: "",
          },
        ],
      });
      const { harness } = await openHarnessWithCapabilities({
        host: { ...host, machineExec },
        includeMachine: true,
      });
      const conv = await submitTurn(
        harness,
        [
          {
            tool: "machine_exec",
            args: { node_id: "server_a", command: "systemctl restart demo" },
          },
        ],
        { homeId: "server_a", machineRole: "server" },
      );
      await vi.waitFor(() => expect(approvals.size).toBe(1));
      const approval = [...approvals.values()][0]!;

      expect(
        await harness.signal(
          approval.toolTaskId as TaskId,
          ApprovalSignal,
          approval.id,
          { approved: true, edited_params_json: unexpectedEdit },
          BACKGROUND_CONTEXT,
        ),
      ).toBe("delivered");

      const results = await waitForToolResults(harness, conv.id);
      expect(results[0]?.isError).toBe(true);
      expect(machineExec).not.toHaveBeenCalled();
      expect(approvals.get(approval.id)?.status).toBe("rejected");
      await harness.close(BACKGROUND_CONTEXT);
    }
  });

  it("fails closed on malformed allowlists", () => {
    for (const raw of ["not json", "null", "{}", '["ping", 42]', '[""]']) {
      expect(parseMcpAllowedTools(raw)).toBeNull();
    }
    expect(parseMcpAllowedTools("[]")).toEqual([]);
  });
});
