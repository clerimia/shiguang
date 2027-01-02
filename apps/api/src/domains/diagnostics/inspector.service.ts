import {
  toIso,
  type InspectorOverview,
  type InspectorRuntimeTask,
  type OutboxMessage,
  type RiskLevel,
  type RunTrace,
  type TriggerKind,
} from "@shiguang/shared";
import { inspectorOutboxMessage } from "../../lib/approval-policy";

export interface InspectorRuntimeTaskRecord {
  id: number;
  conversationId: number;
  kind: string;
  status: InspectorRuntimeTask["status"];
  until?: number;
}

export interface InspectorTriggerRecord {
  id: string;
  task_id: string;
  trigger_kind: TriggerKind;
  cron_expr: string | null;
  fire_at: number | null;
  next_fire_at: number | null;
}

export interface InspectorPendingApprovalRecord {
  id: string;
  session_id: string;
  session_kind: string | null;
  task_id: string | null;
  tool_name: string;
  action_summary: string;
  risk_level: RiskLevel;
  status: "pending" | "approved" | "rejected" | "expired";
  expires_at: number;
  created_at: number;
}

export interface InspectorMemoryRevisionRecord {
  path: string;
  prev_md: string | null;
  next_md: string | null;
}

export interface InspectorServiceDeps {
  ensureReady: () => Promise<void>;
  now: () => number;
  listRunIdByConversationMap: () => Promise<ReadonlyMap<number, string>>;
  inspectRuntimeTasks: () => Promise<readonly InspectorRuntimeTaskRecord[]>;
  latestDreamingRunIds: (limit: number) => Promise<readonly string[]>;
  latestRevisionTimestampForRun: (runId: string) => Promise<number | null>;
  memoryRevisionsForRun: (runId: string) => Promise<readonly InspectorMemoryRevisionRecord[]>;
  listEnabledTriggers: (limit: number) => Promise<readonly InspectorTriggerRecord[]>;
  listRecentOutbox: (limit: number) => Promise<readonly OutboxMessage[]>;
  listPendingApprovals: (limit: number) => Promise<readonly InspectorPendingApprovalRecord[]>;
  listRunTraces: (limit: number) => Promise<readonly RunTrace[]>;
  countPendingOutbox: () => Promise<number>;
  countPendingApprovals: () => Promise<number>;
  countActiveTasks: () => Promise<number>;
  countArtifacts: () => Promise<number>;
  countMemoryFiles: () => Promise<number>;
}

const LATEST_DREAMING_DIFF_LIMIT = 5;

/**
 * Inspector 只读聚合服务：收拢运行时任务、最近 Dreaming 差异、定时触发器、
 * 待处理审批、脱敏出站消息与汇总统计。仅通过只读窄端口取数，不接触 DO、Harness 或 db。
 */
export class InspectorService {
  constructor(private readonly deps: InspectorServiceDeps) {}

  async overview(limit = 20): Promise<InspectorOverview> {
    await this.deps.ensureReady();

    // 保留三段并发顺序：先读取会话映射、运行时快照与 Dreaming 批次，再展开差异，最后汇总列表与统计。
    const [runMap, runtimeTasks, runIds] = await Promise.all([
      this.deps.listRunIdByConversationMap(),
      this.deps.inspectRuntimeTasks(),
      this.deps.latestDreamingRunIds(LATEST_DREAMING_DIFF_LIMIT),
    ]);

    const latestDiffs = await Promise.all(
      runIds.map(async (runId) => {
        const created = await this.deps.latestRevisionTimestampForRun(runId);
        return {
          run_id: runId,
          created_at: toIso(created ?? this.deps.now())!,
          files: [...(await this.deps.memoryRevisionsForRun(runId))],
        };
      }),
    );

    const sleepingTasks: InspectorRuntimeTask[] = runtimeTasks
      .filter((item) => item.status === "sleeping")
      .map((item) => ({
        task_id: item.id,
        conversation_id: item.conversationId,
        session_id: runMap.get(item.conversationId) ?? null,
        kind: item.kind,
        status: item.status,
        until: item.until !== undefined ? toIso(item.until) : null,
      }));

    const [
      enabledTriggers,
      outboxRecent,
      pendingApprovalRows,
      runTraces,
      pendingOutbox,
      pendingApprovals,
      activeTasks,
      artifactsCount,
      memoryFilesCount,
    ] = await Promise.all([
      this.deps.listEnabledTriggers(limit),
      this.deps.listRecentOutbox(limit),
      this.deps.listPendingApprovals(limit),
      this.deps.listRunTraces(limit),
      this.deps.countPendingOutbox(),
      this.deps.countPendingApprovals(),
      this.deps.countActiveTasks(),
      this.deps.countArtifacts(),
      this.deps.countMemoryFiles(),
    ]);

    const activeTimers = enabledTriggers.map((t) => ({
      id: t.id,
      kind: (t.trigger_kind === "once" ? "follow_up" : "schedule") as "follow_up" | "schedule",
      task_id: t.task_id,
      run_id: null,
      due_at: toIso(t.next_fire_at ?? t.fire_at ?? this.deps.now())!,
      status: "pending" as const,
      note: t.cron_expr,
    }));

    return {
      active_timers: activeTimers,
      // 出站审批卡片统一在此脱敏，避免编辑值或秘密载荷经 Inspector 泄漏。
      outbox_recent: outboxRecent.map(inspectorOutboxMessage),
      pending_approvals: pendingApprovalRows.map((row) => ({
        id: row.id,
        session_id: row.session_id,
        session_kind:
          row.session_kind as InspectorOverview["pending_approvals"][number]["session_kind"],
        task_id: row.task_id,
        tool_name: row.tool_name,
        action_summary: row.action_summary,
        risk_level: row.risk_level,
        status: row.status,
        expires_at: toIso(row.expires_at)!,
        created_at: toIso(row.created_at)!,
      })),
      run_traces: [...runTraces],
      latest_dreaming_diffs: latestDiffs,
      sleeping_tasks: sleepingTasks,
      stats: {
        pending_outbox: pendingOutbox,
        pending_approvals: pendingApprovals,
        active_tasks: activeTasks,
        artifacts_count: artifactsCount,
        memory_files: memoryFilesCount,
      },
    };
  }
}
