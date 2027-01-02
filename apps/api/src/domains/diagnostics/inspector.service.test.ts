import type { OutboxMessage, RunTrace } from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import { InspectorService, type InspectorServiceDeps } from "./index";

const NOW = Date.parse("2027-01-02T09:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeApprovalOutboxMessage(id: string): OutboxMessage {
  return {
    id,
    target_channel: "chat",
    channel: "web",
    parts: [
      {
        type: "approval_request",
        approval_id: "apr_secret_1",
        tool_name: "mcp_call",
        action_summary: "调用外部工具",
        risk_level: "high",
        status: "pending",
        expires_at: NOW_ISO,
        payload: {
          server_id: "srv_1",
          tool_name: "secret_op",
          api_key: "sk-must-redact",
          token: "tok-must-redact",
        },
        editable_fields: [
          {
            key: "args",
            label: "参数",
            type: "textarea",
            value: '{"api_key":"sk-must-redact"}',
          },
        ],
      },
    ],
    lineage: {
      turn_id: "turn_1",
      trigger_type: "user_message",
      trigger_source: "chat",
      origin_message_id: null,
      source_channel: "web",
      is_final: false,
    },
    notified: true,
    dispatch_status: "sent",
    created_at: NOW_ISO,
  };
}

function makeRunTrace(id: string): RunTrace {
  return {
    id,
    session_id: "main",
    task_id: "task_1",
    run_id: "run_1",
    trigger_source: "chat",
    batched_event_count: 1,
    duration_ms: 42,
    tokens_used: 120,
    outcome: "sent",
    production_kind: null,
    created_at: NOW_ISO,
  };
}

function createDeps(overrides: Partial<InspectorServiceDeps> = {}): InspectorServiceDeps {
  return {
    ensureReady: vi.fn(async () => {}),
    now: vi.fn(() => NOW),
    listRunIdByConversationMap: vi.fn(async () => new Map([[10, "run_10"]])),
    inspectRuntimeTasks: vi.fn(async () => []),
    latestDreamingRunIds: vi.fn(async () => []),
    latestRevisionTimestampForRun: vi.fn(async () => null),
    memoryRevisionsForRun: vi.fn(async () => []),
    listEnabledTriggers: vi.fn(async () => []),
    listRecentOutbox: vi.fn(async () => []),
    listPendingApprovals: vi.fn(async () => []),
    listRunTraces: vi.fn(async () => []),
    countPendingOutbox: vi.fn(async () => 0),
    countPendingApprovals: vi.fn(async () => 0),
    countActiveTasks: vi.fn(async () => 0),
    countArtifacts: vi.fn(async () => 0),
    countMemoryFiles: vi.fn(async () => 0),
    ...overrides,
  };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

describe("InspectorService", () => {
  it("short-circuits when ensureReady rejects without invoking any downstream read", async () => {
    const deps = createDeps({
      ensureReady: vi.fn(async () => {
        throw new Error("not ready");
      }),
    });

    await expect(new InspectorService(deps).overview()).rejects.toThrow("not ready");
    expect(deps.listRunIdByConversationMap).not.toHaveBeenCalled();
    expect(deps.inspectRuntimeTasks).not.toHaveBeenCalled();
    expect(deps.latestDreamingRunIds).not.toHaveBeenCalled();
    expect(deps.listEnabledTriggers).not.toHaveBeenCalled();
    expect(deps.countMemoryFiles).not.toHaveBeenCalled();
  });

  it("preserves the 3-phase concurrency order and passes default limit 20", async () => {
    const events: string[] = [];
    const phase1RunMap = createDeferred<ReadonlyMap<number, string>>();
    const phase1Tasks = createDeferred<readonly []>();
    const phase1DreamIds = createDeferred<readonly string[]>();
    const phase2Ts = createDeferred<number | null>();
    const phase3Triggers = createDeferred<readonly []>();

    const deps = createDeps({
      ensureReady: async () => {
        events.push("ready");
      },
      listRunIdByConversationMap: async () => {
        events.push("p1:runMap");
        return phase1RunMap.promise;
      },
      inspectRuntimeTasks: async () => {
        events.push("p1:tasks");
        return phase1Tasks.promise;
      },
      latestDreamingRunIds: async (limit) => {
        events.push(`p1:dreamIds:${limit}`);
        return phase1DreamIds.promise;
      },
      latestRevisionTimestampForRun: async (runId) => {
        events.push(`p2:ts:${runId}`);
        return phase2Ts.promise;
      },
      memoryRevisionsForRun: async (runId) => {
        events.push(`p2:revs:${runId}`);
        return [];
      },
      listEnabledTriggers: async (limit) => {
        events.push(`p3:triggers:${limit}`);
        return phase3Triggers.promise;
      },
      listRecentOutbox: async (limit) => {
        events.push(`p3:outbox:${limit}`);
        return [];
      },
      listPendingApprovals: async (limit) => {
        events.push(`p3:approvals:${limit}`);
        return [];
      },
      listRunTraces: async (limit) => {
        events.push(`p3:traces:${limit}`);
        return [];
      },
    });

    const pending = new InspectorService(deps).overview();
    await flushMicrotasks();
    expect(events).toEqual(["ready", "p1:runMap", "p1:tasks", "p1:dreamIds:5"]);

    phase1RunMap.resolve(new Map());
    phase1Tasks.resolve([]);
    phase1DreamIds.resolve(["dream_1"]);
    await flushMicrotasks();
    expect(events).toContain("p2:ts:dream_1");
    expect(events.some((e) => e.startsWith("p3:"))).toBe(false);

    phase2Ts.resolve(NOW - 5_000);
    await flushMicrotasks();
    expect(events).toContain("p2:revs:dream_1");
    expect(events).toContain("p3:triggers:20");
    expect(events).toContain("p3:outbox:20");
    expect(events).toContain("p3:approvals:20");
    expect(events).toContain("p3:traces:20");

    phase3Triggers.resolve([]);
    const result = await pending;
    expect(result.latest_dreaming_diffs).toEqual([
      { run_id: "dream_1", created_at: new Date(NOW - 5_000).toISOString(), files: [] },
    ]);
  });

  it("maps sleeping tasks, dreaming diffs fallback, timers, approvals, stats, and redacts outbox approvals", async () => {
    const t1 = NOW + 60_000;
    const t2 = NOW + 120_000;
    const tExpired = NOW + 3_600_000;
    const revAt = NOW - 10_000;
    const sourceTraces = [makeRunTrace("tr_1")];

    const deps = createDeps({
      listRunIdByConversationMap: async () => new Map([[101, "run_session_101"]]),
      inspectRuntimeTasks: async () => [
        { id: 1, conversationId: 101, kind: "agent", status: "sleeping", until: t1 },
        { id: 2, conversationId: 999, kind: "wait", status: "sleeping" },
        { id: 3, conversationId: 101, kind: "agent", status: "running", until: t2 },
      ],
      latestDreamingRunIds: async () => ["dream_1", "dream_2"],
      latestRevisionTimestampForRun: async (runId) => (runId === "dream_1" ? revAt : null),
      memoryRevisionsForRun: async (runId) => [
        { path: `notes/${runId}.md`, prev_md: null, next_md: "ok" },
      ],
      listEnabledTriggers: vi.fn(async () => [
        {
          id: "trg_once",
          task_id: "task_1",
          trigger_kind: "once" as const,
          cron_expr: null,
          fire_at: t2,
          next_fire_at: null,
        },
        {
          id: "trg_cron_fallback",
          task_id: "task_2",
          trigger_kind: "cron" as const,
          cron_expr: "0 9 * * *",
          fire_at: null,
          next_fire_at: null,
        },
        {
          id: "trg_cron_next",
          task_id: "task_3",
          trigger_kind: "cron" as const,
          cron_expr: "0 10 * * *",
          fire_at: t2,
          next_fire_at: t1,
        },
      ]),
      listRecentOutbox: vi.fn(async () => [makeApprovalOutboxMessage("out_apr_1")]),
      listPendingApprovals: vi.fn(async () => [
        {
          id: "apr_1",
          session_id: "sess_1",
          session_kind: "task",
          task_id: "task_1",
          tool_name: "machine.exec",
          action_summary: "清理缓存",
          risk_level: "high" as const,
          status: "pending" as const,
          expires_at: tExpired,
          created_at: revAt,
        },
      ]),
      listRunTraces: vi.fn(async () => sourceTraces),
      countPendingOutbox: async () => 2,
      countPendingApprovals: async () => 1,
      countActiveTasks: async () => 3,
      countArtifacts: async () => 4,
      countMemoryFiles: async () => 5,
    });

    const overview = await new InspectorService(deps).overview(50);

    expect(deps.listEnabledTriggers).toHaveBeenCalledWith(50);
    expect(deps.listRecentOutbox).toHaveBeenCalledWith(50);
    expect(deps.listPendingApprovals).toHaveBeenCalledWith(50);
    expect(deps.listRunTraces).toHaveBeenCalledWith(50);

    expect(overview.sleeping_tasks).toEqual([
      {
        task_id: 1,
        conversation_id: 101,
        session_id: "run_session_101",
        kind: "agent",
        status: "sleeping",
        until: new Date(t1).toISOString(),
      },
      {
        task_id: 2,
        conversation_id: 999,
        session_id: null,
        kind: "wait",
        status: "sleeping",
        until: null,
      },
    ]);

    expect(overview.latest_dreaming_diffs).toEqual([
      {
        run_id: "dream_1",
        created_at: new Date(revAt).toISOString(),
        files: [{ path: "notes/dream_1.md", prev_md: null, next_md: "ok" }],
      },
      {
        run_id: "dream_2",
        created_at: NOW_ISO,
        files: [{ path: "notes/dream_2.md", prev_md: null, next_md: "ok" }],
      },
    ]);

    expect(overview.active_timers).toEqual([
      {
        id: "trg_once",
        kind: "follow_up",
        task_id: "task_1",
        run_id: null,
        due_at: new Date(t2).toISOString(),
        status: "pending",
        note: null,
      },
      {
        id: "trg_cron_fallback",
        kind: "schedule",
        task_id: "task_2",
        run_id: null,
        due_at: NOW_ISO,
        status: "pending",
        note: "0 9 * * *",
      },
      {
        id: "trg_cron_next",
        kind: "schedule",
        task_id: "task_3",
        run_id: null,
        due_at: new Date(t1).toISOString(),
        status: "pending",
        note: "0 10 * * *",
      },
    ]);

    const part = overview.outbox_recent[0]?.parts[0];
    expect(part?.type).toBe("approval_request");
    if (part?.type === "approval_request") {
      expect(part.editable_fields).toEqual([]);
      expect(JSON.stringify(part.payload)).not.toContain("sk-must-redact");
      expect(JSON.stringify(part.payload)).not.toContain("tok-must-redact");
    }

    expect(overview.pending_approvals).toEqual([
      {
        id: "apr_1",
        session_id: "sess_1",
        session_kind: "task",
        task_id: "task_1",
        tool_name: "machine.exec",
        action_summary: "清理缓存",
        risk_level: "high",
        status: "pending",
        expires_at: new Date(tExpired).toISOString(),
        created_at: new Date(revAt).toISOString(),
      },
    ]);

    expect(overview.stats).toEqual({
      pending_outbox: 2,
      pending_approvals: 1,
      active_tasks: 3,
      artifacts_count: 4,
      memory_files: 5,
    });

    // 返回数组与源数组隔离。
    overview.run_traces.pop();
    expect(sourceTraces).toHaveLength(1);
  });

  it("propagates the exact error from phase 1 without starting phases 2 or 3", async () => {
    const phase1Error = new Error("harness inspect failed");
    const deps = createDeps({
      inspectRuntimeTasks: vi.fn(async () => {
        throw phase1Error;
      }),
    });

    await expect(new InspectorService(deps).overview()).rejects.toBe(phase1Error);
    expect(deps.latestRevisionTimestampForRun).not.toHaveBeenCalled();
    expect(deps.memoryRevisionsForRun).not.toHaveBeenCalled();
    expect(deps.listEnabledTriggers).not.toHaveBeenCalled();
    expect(deps.listRecentOutbox).not.toHaveBeenCalled();
    expect(deps.listPendingApprovals).not.toHaveBeenCalled();
    expect(deps.listRunTraces).not.toHaveBeenCalled();
    expect(deps.countPendingOutbox).not.toHaveBeenCalled();
    expect(deps.countPendingApprovals).not.toHaveBeenCalled();
    expect(deps.countActiveTasks).not.toHaveBeenCalled();
    expect(deps.countArtifacts).not.toHaveBeenCalled();
    expect(deps.countMemoryFiles).not.toHaveBeenCalled();
  });

  it("propagates the exact error from phase 2 revision reads without starting phase 3", async () => {
    const tsError = new Error("revision timestamp read failed");
    const tsFailDeps = createDeps({
      latestDreamingRunIds: vi.fn(async () => ["dream_1"]),
      latestRevisionTimestampForRun: vi.fn(async () => {
        throw tsError;
      }),
    });

    await expect(new InspectorService(tsFailDeps).overview()).rejects.toBe(tsError);
    expect(tsFailDeps.memoryRevisionsForRun).not.toHaveBeenCalled();
    expect(tsFailDeps.listEnabledTriggers).not.toHaveBeenCalled();
    expect(tsFailDeps.listRecentOutbox).not.toHaveBeenCalled();
    expect(tsFailDeps.listPendingApprovals).not.toHaveBeenCalled();
    expect(tsFailDeps.listRunTraces).not.toHaveBeenCalled();
    expect(tsFailDeps.countPendingOutbox).not.toHaveBeenCalled();
    expect(tsFailDeps.countPendingApprovals).not.toHaveBeenCalled();
    expect(tsFailDeps.countActiveTasks).not.toHaveBeenCalled();
    expect(tsFailDeps.countArtifacts).not.toHaveBeenCalled();
    expect(tsFailDeps.countMemoryFiles).not.toHaveBeenCalled();

    const revError = new Error("revision list read failed");
    const revFailDeps = createDeps({
      latestDreamingRunIds: vi.fn(async () => ["dream_1"]),
      latestRevisionTimestampForRun: vi.fn(async () => NOW),
      memoryRevisionsForRun: vi.fn(async () => {
        throw revError;
      }),
    });

    await expect(new InspectorService(revFailDeps).overview()).rejects.toBe(revError);
    expect(revFailDeps.listEnabledTriggers).not.toHaveBeenCalled();
    expect(revFailDeps.listRecentOutbox).not.toHaveBeenCalled();
    expect(revFailDeps.listPendingApprovals).not.toHaveBeenCalled();
    expect(revFailDeps.listRunTraces).not.toHaveBeenCalled();
    expect(revFailDeps.countPendingOutbox).not.toHaveBeenCalled();
    expect(revFailDeps.countPendingApprovals).not.toHaveBeenCalled();
    expect(revFailDeps.countActiveTasks).not.toHaveBeenCalled();
    expect(revFailDeps.countArtifacts).not.toHaveBeenCalled();
    expect(revFailDeps.countMemoryFiles).not.toHaveBeenCalled();
  });
});
