import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { MachineNode } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import { createShiguangExtension, type ShiguangHost } from "../src/agent/pi-extension";
import { publishArtifact } from "../src/durable/artifact-publication";

const node = (id: string, role: MachineNode["role"]): MachineNode => ({
  id,
  name: id,
  role,
  enabled: true,
  trust_mode: role === "primary" ? "autonomous" : "confirm_high_risk",
  status: "online",
  capabilities: ["exec", "read", "read_artifact_bytes"],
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

const toolApi = (
  homeId: string | null,
  machineRole: MachineNode["role"] | null = homeId ? "primary" : null,
): ToolExecutionApi =>
  ({
    conversationId: 1,
    taskId: 1,
    now: () => 1_000,
    memo: async () => undefined,
    snapshot: async () => ({ kind: "task", homeId, machineRole }),
    commit: async () => undefined,
  }) as unknown as ToolExecutionApi;

describe("machine authorization", () => {
  it("does not expose or forward a model-selected task machine", async () => {
    let started: Record<string, unknown> | undefined;
    const host = {
      startTask: async (input: Record<string, unknown>) => {
        started = input;
        return {
          task: { id: "task_a", title: input.title, status: "queued", latest_conclusion: null },
          runId: "run_a",
          status: "queued",
        };
      },
    } as unknown as ShiguangHost;
    const taskStart = createShiguangExtension(host).tools?.find(
      (tool) => tool.name === "task_start",
    );

    expect(taskStart).toBeDefined();
    const parameters = taskStart!.parameters as {
      properties?: Record<string, unknown>;
      additionalProperties?: boolean;
    };
    expect(parameters.properties).not.toHaveProperty("authorized_machine_id");
    expect(parameters.additionalProperties).toBe(false);

    await taskStart!.execute(
      {
        title: "delegate",
        prompt: "run the delegated work",
        authorized_machine_id: "server_b",
      } as never,
      toolApi("home_a"),
      BACKGROUND_CONTEXT,
    );

    expect(started).toMatchObject({
      title: "delegate",
      prompt: "run the delegated work",
      originChannel: "web",
    });
    expect(started).not.toHaveProperty("authorizedMachineId");
  });

  it.each([null, "server_a"])(
    "rejects a model-selected server with startup Home %s missing or demoted",
    async (homeId) => {
      const server = node("server_a", "server");
      const machineExec = vi.fn();
      const host = { machineNodes: async () => [server], machineExec } as unknown as ShiguangHost;
      const tool = createShiguangExtension(host).tools!.find((t) => t.name === "machine_exec")!;
      const result = await tool.execute(
        { node_id: server.id, command: "id" } as never,
        toolApi(homeId),
        BACKGROUND_CONTEXT,
      );
      expect(machineExec).not.toHaveBeenCalled();
      expect(result).toMatchObject({ isError: true });
    },
  );

  it("does not grant read or delivery access to a second server after discovery", async () => {
    const a = node("server_a", "server");
    const b = node("server_b", "server");
    const machineRead = vi.fn(async () => ({ content: "ok", truncated: false }));
    const publish = vi.fn();
    const tools = createShiguangExtension({
      machineNodes: async () => [a, b],
      machineRead,
      publishArtifact: publish,
    } as unknown as ShiguangHost).tools!;
    const execute = (name: string, args: Record<string, unknown>) =>
      tools
        .find((tool) => tool.name === name)!
        .execute(args as never, toolApi(a.id, a.role), BACKGROUND_CONTEXT);
    expect(JSON.stringify(await execute("device_list", {}))).toContain(b.id);
    await execute("machine_read", { path: "a.md" });
    expect(machineRead).toHaveBeenCalledWith({
      nodeId: a.id,
      path: "a.md",
      binding: { id: a.id, role: a.role },
    });
    expect(await execute("machine_read", { node_id: b.id, path: "b.md" })).toMatchObject({
      isError: true,
    });
    expect(machineRead).toHaveBeenCalledTimes(1);
    const delivery = await Promise.resolve(
      execute("publish_artifact", {
        title: "report",
        type: "document",
        source_machine_id: b.id,
        source_machine_path: "b.md",
      }),
    ).catch((error: unknown) => error);
    expect(delivery instanceof Error || (delivery as { isError?: boolean }).isError).toBe(true);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([null, "server_a"])(
    "denies a mismatched publication before reading bytes with a grant of %s",
    async (authorizedMachineId) => {
      const readMachine = vi.fn();
      const context = { authorizedMachineId, readMachine } as unknown as Parameters<
        typeof publishArtifact
      >[0];
      await expect(
        publishArtifact(context, {
          title: "report",
          type: "file",
          taskId: "task_a",
          runId: "run_a",
          source_machine_id: "server_b",
          source_machine_path: "b.bin",
        }),
      ).rejects.toThrow(/设备/);
      expect(readMachine).not.toHaveBeenCalled();
    },
  );

  it("uses the startup Home when unbound and rejects a model-requested other device before execution", async () => {
    const home = node("home_a", "primary");
    const other = node("server_b", "server");
    const machineExec = vi.fn(async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      durationMs: 1,
      timedOut: false,
      truncated: false,
    }));
    const host = {
      machineNodes: async () => [home, other],
      machineExec,
    } as unknown as ShiguangHost;
    const machineTool = createShiguangExtension(host).tools?.find(
      (tool) => tool.name === "machine_exec",
    );

    expect(machineTool).toBeDefined();
    await machineTool!.execute({ command: "id" } as never, toolApi(home.id), BACKGROUND_CONTEXT);
    expect(machineExec).toHaveBeenCalledWith({
      nodeId: home.id,
      command: "id",
      binding: { id: home.id, role: home.role },
    });

    const rejected = await machineTool!.execute(
      { node_id: other.id, command: "id" } as never,
      toolApi(home.id),
      BACKGROUND_CONTEXT,
    );
    expect(rejected).toMatchObject({ isError: true });
    expect(machineExec).toHaveBeenCalledTimes(1);
  });
});
