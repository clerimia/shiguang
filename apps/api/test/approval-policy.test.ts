import { describe, expect, it } from "vitest";
import {
  APPROVAL_SCOPE_DIGEST_KEY,
  attachApprovalScopeDigest,
  computeApprovalScopeDigest,
  isMachineApprovalTool,
  matchesApprovedMachineArguments,
  matchesApprovedMcpArguments,
  matchesApprovedMcpExecution,
  normalizeMachineApprovalScope,
  normalizeMcpApprovalScope,
  stripInternalApprovalParams,
  validateMachineApprovalSnapshot,
  validateMcpApprovalSnapshot,
} from "../src/lib/approval-policy";

const makeDigest = async (
  tool: "machine_exec" | "machine_write" | "machine_browser",
  args: Record<string, unknown>,
  nodeId = "node_a",
) => computeApprovalScopeDigest(normalizeMachineApprovalScope(tool, args, nodeId)!);

describe("approval-policy pure module", () => {
  it("recognizes all three machine approval tools", () => {
    expect(isMachineApprovalTool("machine_exec")).toBe(true);
    expect(isMachineApprovalTool("machine_write")).toBe(true);
    expect(isMachineApprovalTool("machine_browser")).toBe(true);
    expect(isMachineApprovalTool("mcp_call")).toBe(false);
    expect(isMachineApprovalTool("machine.exec")).toBe(false);
  });

  it("strips internal digest keys without mutating the input object", () => {
    const raw = { node_id: "node_a", command: "id", [APPROVAL_SCOPE_DIGEST_KEY]: "a".repeat(64) };
    expect(stripInternalApprovalParams(raw)).toEqual({ node_id: "node_a", command: "id" });
    expect(raw[APPROVAL_SCOPE_DIGEST_KEY]).toBe("a".repeat(64));
  });

  it("matches machine_exec only when node, command, cwd, and timeout_ms match", async () => {
    const digest = await makeDigest("machine_exec", {
      command: "systemctl restart demo",
      cwd: undefined,
      timeout_ms: 5000,
    });
    const paramsJson = JSON.stringify(
      attachApprovalScopeDigest(
        { node_id: "node_a", command: "systemctl restart demo", cwd: "." },
        digest,
      ),
    );

    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        paramsJson,
        { node_id: "node_a", command: "systemctl restart demo", cwd: "", timeout_ms: 5000 },
        "node_a",
      ),
    ).toBe(true);
    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        paramsJson,
        { node_id: "node_a", command: "systemctl restart other", cwd: ".", timeout_ms: 5000 },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        paramsJson,
        { node_id: "node_a", command: "systemctl restart demo", cwd: "sub", timeout_ms: 5000 },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        paramsJson,
        { node_id: "node_a", command: "systemctl restart demo", cwd: ".", timeout_ms: 10000 },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        paramsJson,
        { node_id: "node_b", command: "systemctl restart demo", cwd: ".", timeout_ms: 5000 },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_exec",
        JSON.stringify({ node_id: "node_a", command: "systemctl restart demo", cwd: "." }),
        { node_id: "node_a", command: "systemctl restart demo", cwd: ".", timeout_ms: 5000 },
        "node_a",
      ),
    ).toBe(false);
  });

  it("matches machine_write by digest over path, content, and append", async () => {
    const digest = await makeDigest("machine_write", {
      path: "deploy.sh",
      content: "secret-body-v1",
      append: false,
    });
    const paramsJson = JSON.stringify(
      attachApprovalScopeDigest({ node_id: "node_a", path: "deploy.sh", append: false }, digest),
    );
    expect(paramsJson).not.toContain("secret-body-v1");

    expect(
      await matchesApprovedMachineArguments(
        "machine_write",
        paramsJson,
        { node_id: "node_a", path: "deploy.sh", content: "secret-body-v1", append: false },
        "node_a",
      ),
    ).toBe(true);
    expect(
      await matchesApprovedMachineArguments(
        "machine_write",
        paramsJson,
        { node_id: "node_a", path: "deploy.sh", content: "secret-body-v2", append: false },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_write",
        paramsJson,
        { node_id: "node_a", path: "deploy.sh", content: "secret-body-v1", append: true },
        "node_a",
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMachineArguments(
        "machine_write",
        paramsJson,
        { node_id: "node_a", path: "other.sh", content: "secret-body-v1", append: false },
        "node_a",
      ),
    ).toBe(false);
  });

  it("matches machine_browser by digest over action, spaceId, name, normalized url, ref, and text", async () => {
    const digest = await makeDigest("machine_browser", {
      action: "fill",
      spaceId: 2,
      name: "login-form",
      url: "https://example.com",
      ref: "secret-ref-1",
      text: "secret-text-1",
    });
    const paramsJson = JSON.stringify(
      attachApprovalScopeDigest({ node_id: "node_a", action: "fill", spaceId: 2 }, digest),
    );
    expect(paramsJson).not.toContain("secret-ref-1");
    expect(paramsJson).not.toContain("secret-text-1");
    expect(paramsJson).not.toContain("example.com");

    expect(
      await matchesApprovedMachineArguments(
        "machine_browser",
        paramsJson,
        {
          node_id: "node_a",
          action: "fill",
          spaceId: 2,
          name: "login-form",
          url: "https://example.com/",
          ref: "secret-ref-1",
          text: "secret-text-1",
        },
        "node_a",
      ),
    ).toBe(true);
    for (const override of [
      { action: "click" },
      { spaceId: 1 },
      { name: "other-form" },
      { url: "https://evil.example/" },
      { ref: "secret-ref-2" },
      { text: "secret-text-2" },
    ]) {
      expect(
        await matchesApprovedMachineArguments(
          "machine_browser",
          paramsJson,
          {
            node_id: "node_a",
            action: "fill",
            spaceId: 2,
            name: "login-form",
            url: "https://example.com/",
            ref: "secret-ref-1",
            text: "secret-text-1",
            ...override,
          },
          "node_a",
        ),
      ).toBe(false);
    }
  });

  it("canonicalizes MCP args and validates unedited vs owner-edited execution scopes", async () => {
    const digest = await computeApprovalScopeDigest(
      normalizeMcpApprovalScope("mcp_1", "create_issue", { b: 2, a: { y: 1, x: 0 } }),
    );
    const paramsJson = JSON.stringify(
      attachApprovalScopeDigest({ server_id: "mcp_1", tool_name: "create_issue" }, digest),
    );

    expect(
      await matchesApprovedMcpArguments(paramsJson, "mcp_1", "create_issue", {
        a: { x: 0, y: 1 },
        b: 2,
      }),
    ).toBe(true);
    expect(
      await matchesApprovedMcpArguments(paramsJson, "mcp_1", "create_issue", {
        a: { x: 9, y: 1 },
        b: 2,
      }),
    ).toBe(false);
    expect(
      await matchesApprovedMcpExecution(
        { params_json: paramsJson, edited_params_json: null },
        "mcp_1",
        "create_issue",
        { a: { x: 0, y: 1 }, b: 2 },
      ),
    ).toBe(true);
    expect(
      await matchesApprovedMcpExecution(
        {
          params_json: paramsJson,
          edited_params_json: JSON.stringify({ arguments_json: '{"z":1,"a":2}' }),
        },
        "mcp_1",
        "create_issue",
        { a: 2, z: 1 },
      ),
    ).toBe(true);
    expect(
      await matchesApprovedMcpExecution(
        {
          params_json: paramsJson,
          edited_params_json: JSON.stringify({ arguments_json: '{"z":1,"a":2}' }),
        },
        "mcp_1",
        "create_issue",
        { a: 999, z: 1 },
      ),
    ).toBe(false);
    expect(
      await matchesApprovedMcpExecution(
        {
          params_json: paramsJson,
          edited_params_json: JSON.stringify({ arguments_json: "[]" }),
        },
        "mcp_1",
        "create_issue",
        {},
      ),
    ).toBe(false);
  });

  it("validates snapshot context including tool_task_id, expiry, boundRun status, and unbound MCP", async () => {
    const machineDigest = await makeDigest("machine_exec", { command: "id" });
    const machineApproval = {
      task_id: "task_1",
      run_id: "run_1",
      tool_task_id: 42,
      authorized_machine_id: "node_a",
      tool_name: "machine_exec",
      tool_call_id: "call_1",
      params_json: JSON.stringify(
        attachApprovalScopeDigest({ node_id: "node_a", command: "id", cwd: "." }, machineDigest),
      ),
      expires_at: 2_000,
    };

    expect(
      validateMachineApprovalSnapshot(machineApproval, {
        taskId: "task_1",
        runId: "run_1",
        toolTaskId: 42,
        toolName: "machine_exec",
        toolCallId: "call_1",
        machineId: "node_a",
        boundRun: { task_id: "task_1", authorized_machine_id: "node_a", status: "waiting" },
        now: 1_500,
        requireActiveRun: true,
      }),
    ).toEqual({ ok: true, machineId: "node_a" });
    expect(validateMachineApprovalSnapshot(machineApproval, { toolTaskId: 99 }).ok).toBe(false);
    expect(validateMachineApprovalSnapshot(machineApproval, { now: 2_000 }).ok).toBe(false);
    expect(
      validateMachineApprovalSnapshot(machineApproval, {
        boundRun: { task_id: "task_1", authorized_machine_id: "node_a", status: "cancelled" },
        requireActiveRun: true,
      }).ok,
    ).toBe(false);
    expect(
      validateMachineApprovalSnapshot({
        ...machineApproval,
        params_json: JSON.stringify({ node_id: "node_a", command: "id", cwd: "." }),
      }).ok,
    ).toBe(false);

    const mcpDigest = await computeApprovalScopeDigest(
      normalizeMcpApprovalScope("mcp_1", "ping", {}),
    );
    expect(
      validateMcpApprovalSnapshot(
        {
          session_id: "main",
          task_id: null,
          run_id: null,
          tool_task_id: 7,
          authorized_machine_id: null,
          tool_name: "mcp_call",
          tool_call_id: "call_m",
          params_json: JSON.stringify(
            attachApprovalScopeDigest({ server_id: "mcp_1", tool_name: "ping" }, mcpDigest),
          ),
          expires_at: 5_000,
        },
        {
          sessionId: "main",
          taskId: null,
          runId: null,
          toolTaskId: 7,
          toolName: "mcp_call",
          toolCallId: "call_m",
          serverId: "mcp_1",
          mcpToolName: "ping",
          now: 1_000,
        },
      ),
    ).toEqual({ ok: true, serverId: "mcp_1", toolName: "ping" });
  });
});
