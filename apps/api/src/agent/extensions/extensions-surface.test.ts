import { describe, expect, it } from "vitest";
import {
  MEMORY_INDEX_PATH,
  isProtectedMemory,
  type MemoryDeleteOutcome,
} from "../../domains/memory";
import { isMcpToolAllowed as repoIsMcpToolAllowed } from "../../durable/repos/capabilities";
import {
  isProtectedMemory as repoIsProtectedMemory,
  MEMORY_INDEX_PATH as REPO_MEMORY_INDEX_PATH,
  type MemoryDeleteOutcome as RepoMemoryDeleteOutcome,
} from "../../durable/repos/memory";
import { isMcpToolAllowed } from "../../lib/capability-rules";
import {
  ALL_SHIGUANG_TOOL_NAMES,
  createShiguangExtension,
  createShiguangExtensions,
  type ShiguangHost,
} from "../pi-extension";
import { CAPABILITIES_TOOL_NAMES, MEMORY_IMPORT_TOOL_NAMES, TOOL_SETS } from "../profile";
import { MEMORY_MOMENT_TOOL_NAMES } from "./memory-moment";
import { createScheduleTools } from "./schedule-tools";
import { createTaskTools } from "./task-tools";
import { createTaskExtension, TASK_TOOL_NAMES, type TaskExtensionHost } from "./tasks";

const EXPECTED_TASK_TOOLS = [
  "task_start",
  "task_list",
  "task_get",
  "task_update",
  "task_cancel",
] as const;

const EXPECTED_SCHEDULE_TOOLS = [
  "schedule_list",
  "schedule_get",
  "schedule_create",
  "schedule_update",
  "schedule_remove",
  "send_message",
  "report_result",
] as const;

const EXPECTED_ALL_TASK_EXTENSION_TOOLS = [
  ...EXPECTED_TASK_TOOLS,
  ...EXPECTED_SCHEDULE_TOOLS,
] as const;

const EXPECTED_MEMORY_IMPORT_TOOLS = [
  "memory_read",
  "memory_list",
  "memory_write",
  "report_result",
] as const;

describe("agent extensions surface parity", () => {
  it("preserves exact tool name lists and TOOL_SETS definitions", () => {
    expect(TASK_TOOL_NAMES).toEqual(EXPECTED_ALL_TASK_EXTENSION_TOOLS);
    expect(MEMORY_IMPORT_TOOL_NAMES).toEqual(EXPECTED_MEMORY_IMPORT_TOOLS);
    expect(CAPABILITIES_TOOL_NAMES).toEqual([
      "web_search",
      "web_fetch",
      "mcp_list_tools",
      "mcp_call",
      "skill_load",
    ]);
    expect(MEMORY_MOMENT_TOOL_NAMES).toEqual([
      "moment_search",
      "memory_list",
      "memory_read",
      "memory_write",
      "memory_delete",
    ]);

    expect(TOOL_SETS.channel_root).toEqual([
      "moment_search",
      "memory_list",
      "memory_read",
      "memory_write",
      ...EXPECTED_ALL_TASK_EXTENSION_TOOLS.slice(0, 10),
      ...CAPABILITIES_TOOL_NAMES,
      "publish_artifact",
      "list_artifacts",
      "read_artifact",
      "send_message",
      "report_result",
    ]);
    expect(TOOL_SETS.task).toEqual([
      "moment_search",
      "memory_list",
      "memory_read",
      "memory_write",
      "schedule_list",
      "schedule_get",
      "schedule_create",
      "schedule_update",
      "schedule_remove",
      ...CAPABILITIES_TOOL_NAMES,
      "publish_artifact",
      "list_artifacts",
      "read_artifact",
      "device_list",
      "machine_list",
      "machine_read",
      "machine_write",
      "machine_exec",
      "machine_browser",
      "send_message",
      "report_result",
    ]);
    expect(TOOL_SETS.dreaming).toEqual([
      "moment_search",
      "memory_list",
      "memory_read",
      "memory_write",
      "memory_delete",
      "list_artifacts",
      "report_result",
    ]);
  });

  it("registers split task and schedule tools in the exact same order with lifecycle hook", () => {
    const stubHost = {} as TaskExtensionHost;
    const taskTools = createTaskTools(stubHost);
    const scheduleTools = createScheduleTools(stubHost);
    const extension = createTaskExtension(stubHost);

    expect(taskTools.map((tool) => tool.name)).toEqual(EXPECTED_TASK_TOOLS);
    expect(scheduleTools.map((tool) => tool.name)).toEqual(EXPECTED_SCHEDULE_TOOLS);
    expect(extension.name).toBe("shiguang.tasks");
    expect(extension.tools?.map((tool) => tool.name)).toEqual(EXPECTED_ALL_TASK_EXTENSION_TOOLS);
    expect(extension.hooks).toHaveLength(1);
  });

  it("registers all shiguang tools once without duplicates across the combined extension", () => {
    const stubHost = {} as ShiguangHost;
    const extensions = createShiguangExtensions(stubHost);
    const combined = createShiguangExtension(stubHost);
    const names = combined.tools?.map((tool) => tool.name) ?? [];

    expect(extensions.map((ext) => ext.name)).toEqual([
      "shiguang.memory_moment",
      "shiguang.tasks",
      "shiguang.capabilities",
      "shiguang.core",
      "shiguang.machine",
    ]);
    expect(new Set(names).size).toBe(names.length);
    expect(names.slice().sort()).toEqual(ALL_SHIGUANG_TOOL_NAMES.slice().sort());
  });
});

describe("isMcpToolAllowed rules", () => {
  it("denies disabled servers, empty tool names, and null allowlists", () => {
    expect(isMcpToolAllowed({ enabled: false, allowedTools: [] }, "search")).toBe(false);
    expect(isMcpToolAllowed({ enabled: false, allowedTools: ["search"] }, "search")).toBe(false);
    expect(isMcpToolAllowed({ enabled: true, allowedTools: [] }, "")).toBe(false);
    expect(isMcpToolAllowed({ enabled: true, allowedTools: null }, "search")).toBe(false);
  });

  it("allows all tools on empty allowlist and enforces explicit allowlist when non-empty", () => {
    expect(isMcpToolAllowed({ enabled: true, allowedTools: [] }, "any_tool")).toBe(true);
    expect(isMcpToolAllowed({ enabled: true, allowedTools: ["a", "b"] }, "a")).toBe(true);
    expect(isMcpToolAllowed({ enabled: true, allowedTools: ["a", "b"] }, "c")).toBe(false);
  });

  it("keeps compatibility re-exports aligned with domain and lib rules", () => {
    expect(repoIsMcpToolAllowed).toBe(isMcpToolAllowed);
    expect(REPO_MEMORY_INDEX_PATH).toBe(MEMORY_INDEX_PATH);
    expect(repoIsProtectedMemory).toBe(isProtectedMemory);
    const sampleOutcome: MemoryDeleteOutcome = { status: "deleted", path: "notes/a.md" };
    const compatOutcome: RepoMemoryDeleteOutcome = sampleOutcome;
    expect(compatOutcome).toEqual(sampleOutcome);
  });
});
