import {
  newId,
  type ArtifactRef,
  type Channel,
  type CreateTaskRequest,
  type MessageLineage,
  type OutboxMessage,
  type Task,
  type TaskEffort,
  type TaskRun,
  type TaskRunStatus,
} from "@shiguang/shared";
import { createTaskRow, getTaskRow, type TaskRow } from "../../durable/repos/tasks";
import { createTriggerRow, syncTaskScheduleSummary } from "../../durable/repos/triggers";
import type { SqliteExecutor } from "../../durable/sqlite";
import { notFound } from "../../lib/api-error";
import { truncate } from "../../lib/text";
import { getTask } from "./task-queries";
import { enqueueTaskRunIdempotent, getTaskRunRow, mapTaskRun } from "./task-runs.repo";

/** 助手委派工具 `task_start` 创建一次性子任务的输入契约。 */
export interface StartTaskToolInput {
  title: string;
  prompt: string;
  effort?: TaskEffort;
  originChannel: Channel;
  targetChannel?: Channel;
  expectedOutputs?: string[];
  priorArtifactRefs?: ArtifactRef[];
  authorizedMachineId?: string | null;
  turnId: string | null;
  originMessageId: string | null;
}

/** `TaskCreationService` 依赖的最小运行时端口（不透明 fence 与受保护事务由 DO 提供）。 */
export interface TaskCreationServiceDeps<TFence = unknown> {
  getDb(): SqliteExecutor;
  ensureReady(): Promise<void>;
  assertOperating(): void;
  captureOperatingFence(): Promise<TFence>;
  isFenceActive(fence: TFence): Promise<boolean>;
  runIfFenceActive<T>(
    fence: TFence,
    fn: (tx: SqliteExecutor) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }>;
  createOperatingModeError(): Error;
  now(): number;
  getTimezone(): string;
  postInitialCard(input: {
    channel: string;
    sourceChannel: Channel;
    parts: OutboxMessage["parts"];
    notified: boolean;
    isFinal: boolean;
    lineage: MessageLineage;
    runAnswerId: string;
    fence: TFence;
  }): Promise<unknown>;
  drainTasks(): Promise<unknown>;
  syncTaskParts(taskId: string, fence: TFence): Promise<unknown>;
  syncAlarm(): Promise<unknown>;
}

/** 任务创建与入队编排服务：统一承载 HTTP 创建、手动触发与助手委派三条入口。 */
export class TaskCreationService<TFence = unknown> {
  constructor(private readonly deps: TaskCreationServiceDeps<TFence>) {}

  /** 创建定时例行任务（单事务）或一次性任务（同一 fence 两事务 + 入队）。 */
  async createTask(input: CreateTaskRequest): Promise<Task> {
    await this.deps.ensureReady();
    const fence = await this.deps.captureOperatingFence();
    const now = this.deps.now();
    const targetChannel: Channel = input.target_channel ?? "web";
    const effort: TaskEffort = input.effort ?? "medium";

    if (input.kind === "routine") {
      const tz = input.timezone ?? this.deps.getTimezone();
      const fireAtMs = input.fire_at ? Date.parse(input.fire_at) : null;
      const crons = input.crons ?? [];
      const isOnce = Boolean(input.once) || (crons.length === 0 && fireAtMs !== null);
      const created = await this.deps.runIfFenceActive(fence, async (tx) => {
        const taskRow = await createTaskRow(
          tx,
          {
            kind: "routine",
            title: input.title.trim(),
            prompt: input.prompt.trim(),
            status: "scheduled",
            source: "routine_schedule",
            sourceChannel: targetChannel,
            originChannel: targetChannel,
            targetChannel,
            effort,
            crons,
            times: input.times ?? [],
            timezone: tz,
            scheduleStatus: "active",
            once: isOnce,
            nextRunAt: fireAtMs ?? undefined,
            sourceMomentIds: input.source_moment_ids ?? [],
            sourceArtifactRefs: input.source_artifact_refs ?? [],
            authorizedMachineId: input.authorized_machine_id ?? null,
          },
          now,
        );

        if (fireAtMs !== null && crons.length === 0) {
          await createTriggerRow(
            tx,
            {
              taskId: taskRow.id,
              triggerKind: "once",
              fireAt: fireAtMs,
              timezone: tz,
              targetChannel,
              enabled: true,
            },
            now,
          );
        } else {
          for (const expr of crons) {
            await createTriggerRow(
              tx,
              {
                taskId: taskRow.id,
                triggerKind: isOnce ? "once" : "cron",
                cronExpr: expr,
                fireAt: isOnce ? fireAtMs : null,
                timezone: tz,
                targetChannel,
                enabled: true,
              },
              now,
            );
          }
        }
        await syncTaskScheduleSummary(tx, taskRow.id, now);
        return (await getTask(tx, taskRow.id))!;
      });
      if (!created.ok) throw this.deps.createOperatingModeError();
      if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
      return created.value;
    }

    const created = await this.deps.runIfFenceActive(fence, (tx) =>
      createTaskRow(
        tx,
        {
          kind: "one_off",
          title: input.title.trim(),
          prompt: input.prompt.trim(),
          status: "queued",
          source: "user_request",
          sourceChannel: targetChannel,
          originChannel: targetChannel,
          targetChannel,
          effort,
          sourceMomentIds: input.source_moment_ids ?? [],
          sourceArtifactRefs: input.source_artifact_refs ?? [],
          authorizedMachineId: input.authorized_machine_id ?? null,
        },
        now,
      ),
    );
    if (!created.ok) throw this.deps.createOperatingModeError();
    const { task } = await this.enqueueAndMaybeStartTask({
      taskRow: created.value,
      sourceChannel: targetChannel,
      targetChannel,
      dedupeKey: input.client_event_id ? `task:${input.client_event_id}` : null,
      postInitialStatusCard: true,
      fence,
    });
    return task;
  }

  /** 手动立即触发指定任务：先断言运行态并读取任务行，再进入入队流程。 */
  async runTaskNow(id: string): Promise<TaskRun> {
    await this.deps.ensureReady();
    this.deps.assertOperating();
    const row = await getTaskRow(this.deps.getDb(), id);
    if (!row) throw notFound("任务不存在");
    const { run } = await this.enqueueAndMaybeStartTask({
      taskRow: row,
      sourceChannel: row.source_channel,
      targetChannel: row.target_channel,
      triggerType: row.kind === "routine" ? "routine_schedule" : "background_task",
      triggerSource: "manual_run",
      postInitialStatusCard: row.kind !== "routine",
    });
    return run;
  }

  /** 助手委派创建一次性子任务：保留原有先直接建行、再捕获 fence 入队且不发初始卡片的时序。 */
  async startTask(
    input: StartTaskToolInput,
  ): Promise<{ task: Task; runId: string; status: TaskRunStatus }> {
    const now = this.deps.now();
    const originChannel = input.originChannel;
    const targetChannel = input.targetChannel ?? originChannel;
    const taskRow = await createTaskRow(
      this.deps.getDb(),
      {
        kind: "one_off",
        title: input.title,
        prompt: input.prompt,
        status: "queued",
        source: "agent_delegation",
        sourceChannel: originChannel,
        originChannel,
        targetChannel,
        effort: input.effort ?? "medium",
        expectedOutputs: input.expectedOutputs ?? [],
        sourceArtifactRefs: input.priorArtifactRefs ?? [],
        authorizedMachineId: input.authorizedMachineId ?? null,
        turnId: input.turnId,
        originMessageId: input.originMessageId,
      },
      now,
    );
    const { task, run } = await this.enqueueAndMaybeStartTask({
      taskRow,
      sourceChannel: originChannel,
      targetChannel,
      turnId: input.turnId,
      originMessageId: input.originMessageId,
      triggerType: "background_task",
      triggerSource: "agent_delegation",
      postInitialStatusCard: false,
    });
    return { task, runId: run.id, status: run.status };
  }

  /** 私有共享入队编排：保持三次 fence 复检与卡片/派发/同步/回读顺序。 */
  private async enqueueAndMaybeStartTask(input: {
    taskRow: TaskRow;
    sourceChannel: Channel;
    targetChannel: Channel;
    triggerType?: MessageLineage["trigger_type"];
    triggerSource?: string;
    turnId?: string | null;
    originMessageId?: string | null;
    postInitialStatusCard: boolean;
    dedupeKey?: string | null;
    fence?: TFence;
  }): Promise<{ task: Task; run: TaskRun }> {
    const fence = input.fence ?? (await this.deps.captureOperatingFence());
    const now = this.deps.now();
    const turnId = input.turnId ?? newId("turn");
    const triggerType =
      input.triggerType ??
      (input.taskRow.kind === "routine" ? "routine_schedule" : "background_task");
    const triggerSource = input.triggerSource ?? input.taskRow.source;

    const enqueued = await this.deps.runIfFenceActive(fence, (tx) =>
      enqueueTaskRunIdempotent(
        tx,
        {
          taskId: input.taskRow.id,
          dedupeKey: input.dedupeKey ?? null,
          sessionKind: "task",
          status: "queued",
          triggerType,
          triggerSource,
          sourceChannel: input.sourceChannel,
          targetChannel: input.targetChannel,
          plannedAt: now,
          turnId,
          originMessageId: input.originMessageId ?? null,
        },
        now,
      ),
    );
    if (!enqueued.ok) throw this.deps.createOperatingModeError();
    const { run: runRow } = enqueued.value;

    if (input.postInitialStatusCard && (await this.deps.isFenceActive(fence))) {
      await this.deps.postInitialCard({
        channel: `chat:${input.targetChannel}`,
        sourceChannel: input.targetChannel,
        parts: [
          {
            type: "task_status",
            task_id: input.taskRow.id,
            run_id: runRow.id,
            title: input.taskRow.title,
            status: "queued",
            summary: `${input.taskRow.source === "agent_delegation" ? "由助手拆解" : "手动创建"} · ${truncate(input.taskRow.prompt, 60)}`,
          },
        ],
        notified: true,
        isFinal: true,
        lineage: {
          turn_id: turnId,
          trigger_type: triggerType,
          trigger_source: triggerSource,
          origin_message_id: input.originMessageId ?? null,
          source_channel: input.targetChannel,
          is_final: true,
        },
        runAnswerId: `task-init:${runRow.id}`,
        fence,
      });
    }

    if (await this.deps.isFenceActive(fence)) {
      await this.deps.drainTasks();
    }
    if (await this.deps.isFenceActive(fence)) {
      await this.deps.syncTaskParts(input.taskRow.id, fence);
      await this.deps.syncAlarm();
    }

    const db = this.deps.getDb();
    const task = (await getTask(db, input.taskRow.id))!;
    const run = mapTaskRun((await getTaskRunRow(db, runRow.id))!);
    return { task, run };
  }
}
