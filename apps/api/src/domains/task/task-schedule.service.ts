import type {
  ArtifactRef,
  Channel,
  Task,
  TaskEffort,
  TaskRun,
  TaskTrigger,
  TriggerKind,
  UpdateTaskRequest,
} from "@shiguang/shared";
import { createTaskRow, deleteTaskRow, getTaskRow, updateTaskRow } from "../../durable/repos/tasks";
import {
  createTriggerRow,
  deleteTriggerRow,
  getTriggerRow,
  listAllTriggers,
  listTriggersForTask,
  mapTaskTrigger,
  syncTaskScheduleSummary,
  updateTriggerRow,
  type TaskTriggerRow,
} from "../../durable/repos/triggers";
import type { SqliteExecutor } from "../../durable/sqlite";
import { ApiError, badRequest } from "../../lib/api-error";
import { isValidCron, nextRunAt } from "../../lib/cron";
import { getTask } from "./task-queries";
import { listTaskRunRows, mapTaskRun } from "./task-runs.repo";

/** 定时规则列表工具项契约（与 `ScheduleToolsHost.listSchedules` 一致）。 */
interface ScheduleListItem {
  id: string;
  task_id: string;
  title: string;
  trigger_kind: TriggerKind;
  cron_expr: string | null;
  fire_at: number | null;
  timezone: string;
  target_channel: Channel;
  effort: TaskEffort;
  enabled: boolean;
  is_system: boolean;
  next_fire_at: number | null;
  last_fired_at: number | null;
}

/** `TaskScheduleService` 依赖的最小运行时、恢复队列代际保护与跨领域窄端口。 */
export interface TaskScheduleServiceDeps<TFence = unknown> {
  getDb(): SqliteExecutor;
  ensureReady(): Promise<void>;
  captureOperatingFence(): Promise<TFence>;
  isFenceActive(fence: TFence): Promise<boolean>;
  runIfFenceActive<T>(
    fence: TFence,
    fn: (tx: SqliteExecutor) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }>;
  createOperatingModeError(): Error;
  now(): number;
  syncAlarm(): Promise<unknown>;
  listArtifactRefsForRun(runId: string): Promise<ArtifactRef[]>;
  morningBriefingTaskId: string;
  eveningBriefingTaskId: string;
  updateBriefingTime(
    period: "morning" | "evening",
    timeStr: string,
    now: number,
    executor: SqliteExecutor,
  ): Promise<unknown>;
}

const findTriggerOrFirstByTask = async (
  db: SqliteExecutor,
  scheduleId: string,
): Promise<TaskTriggerRow | null> => {
  const trg = await getTriggerRow(db, scheduleId);
  if (trg) return trg;
  const byTask = await listTriggersForTask(db, scheduleId);
  return byTask[0] ?? null;
};

/** 任务定义变更与定时触发器管理服务：承载 HTTP 更新/删除与 Host 五个定时工具。 */
export class TaskScheduleService<TFence = unknown> {
  constructor(private readonly deps: TaskScheduleServiceDeps<TFence>) {}

  /** 在恢复队列与运行代际 fence 保护下执行写入；冻结或代际失效时立即拒绝且不入队重放。 */
  private async runGuarded<T>(fence: TFence, fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    const result = await this.deps.runIfFenceActive(fence, fn);
    if (!result.ok) throw this.deps.createOperatingModeError();
    return result.value;
  }

  /** HTTP PATCH 任务定义更新：保持任务、触发器与调度摘要同事务原子更新，并与恢复冻结有序。 */
  async updateTask(id: string, input: UpdateTaskRequest): Promise<Task | null> {
    await this.deps.ensureReady();
    const fence = await this.deps.captureOperatingFence();
    const now = this.deps.now();
    const updated = await this.runGuarded(fence, async (tx) => {
      const existing = await getTaskRow(tx, id);
      if (!existing) return false;

      await updateTaskRow(
        tx,
        id,
        {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(input.target_channel !== undefined ? { target_channel: input.target_channel } : {}),
          ...(input.crons !== undefined ? { crons: input.crons } : {}),
          ...(input.times !== undefined ? { times: input.times } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          ...(input.schedule_status !== undefined
            ? { schedule_status: input.schedule_status }
            : {}),
          ...(input.once !== undefined ? { once: input.once } : {}),
          ...(input.authorized_machine_id !== undefined
            ? { authorized_machine_id: input.authorized_machine_id }
            : {}),
          ...(input.source_artifact_refs
            ? {
                source_artifact_refs: [
                  ...new Map(
                    input.source_artifact_refs.map((ref) => [
                      `${ref.artifact_id}:${ref.version}`,
                      ref,
                    ]),
                  ).values(),
                ],
              }
            : {}),
        },
        now,
      );

      // 仅例行任务同步触发器集合与调度摘要。
      if (existing.kind === "routine") {
        const triggers = await listTriggersForTask(tx, id);
        const nextTimezone = input.timezone ?? existing.timezone;
        const nextTarget = input.target_channel ?? existing.target_channel;
        const nextEnabled =
          input.schedule_status !== undefined ? input.schedule_status === "active" : undefined;
        const fireAtMs =
          input.fire_at === undefined
            ? undefined
            : input.fire_at === null
              ? null
              : Date.parse(input.fire_at);

        if (input.crons !== undefined) {
          const primary = triggers[0];
          if (input.crons.length === 1 && primary && triggers.length === 1) {
            await updateTriggerRow(
              tx,
              primary.id,
              {
                triggerKind: (input.once ?? existing.once === 1) ? "once" : "cron",
                cronExpr: input.crons[0]!,
                ...(fireAtMs !== undefined ? { fireAt: fireAtMs } : {}),
                timezone: nextTimezone,
                targetChannel: nextTarget,
                ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
              },
              now,
            );
          } else {
            for (const t of triggers) await deleteTriggerRow(tx, t.id);
            for (const expr of input.crons) {
              await createTriggerRow(
                tx,
                {
                  taskId: id,
                  triggerKind: (input.once ?? existing.once === 1) ? "once" : "cron",
                  cronExpr: expr,
                  fireAt: fireAtMs ?? null,
                  timezone: nextTimezone,
                  targetChannel: nextTarget,
                  enabled: nextEnabled ?? existing.schedule_status === "active",
                },
                now,
              );
            }
          }
        } else {
          for (const t of triggers) {
            await updateTriggerRow(
              tx,
              t.id,
              {
                ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
                ...(input.target_channel !== undefined
                  ? { targetChannel: input.target_channel }
                  : {}),
                ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
                ...(fireAtMs !== undefined ? { fireAt: fireAtMs, triggerKind: "once" } : {}),
              },
              now,
            );
          }
        }
        await syncTaskScheduleSummary(tx, id, now);
      }
      return true;
    });
    if (!updated) return null;

    if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
    return getTask(this.deps.getDb(), id);
  }

  /** HTTP DELETE 删除任务：将查询系统保护与删除纳入同一 fence 保护窗口，杜绝冻结竞态。 */
  async deleteTask(id: string): Promise<boolean> {
    await this.deps.ensureReady();
    const fence = await this.deps.captureOperatingFence();
    const now = this.deps.now();
    const ok = await this.runGuarded(fence, async (tx) => {
      const existing = await getTaskRow(tx, id);
      if (existing?.is_system === 1) {
        throw new ApiError(403, "SYSTEM_TASK_PROTECTED", "系统内置定时任务不能删除");
      }
      return deleteTaskRow(tx, id, now);
    });
    if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
    return ok;
  }

  /** Host 工具 `schedule_list`：列出定时触发规则及其所属任务元信息。 */
  async listSchedules(filter: {
    enabled?: boolean;
    kind?: TriggerKind;
    limit?: number;
  }): Promise<ScheduleListItem[]> {
    const db = this.deps.getDb();
    const triggers = await listAllTriggers(db, {
      ...(filter.enabled !== undefined ? { enabled: filter.enabled } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
      limit: filter.limit ?? 50,
    });
    const items: ScheduleListItem[] = [];
    for (const trg of triggers) {
      const task = await getTaskRow(db, trg.task_id);
      if (!task) continue;
      items.push({
        id: trg.id,
        task_id: trg.task_id,
        title: task.title,
        trigger_kind: trg.trigger_kind,
        cron_expr: trg.cron_expr,
        fire_at: trg.fire_at,
        timezone: trg.timezone,
        target_channel: trg.target_channel,
        effort: task.effort,
        enabled: trg.enabled === 1,
        is_system: task.is_system === 1,
        next_fire_at: trg.next_fire_at,
        last_fired_at: trg.last_fired_at,
      });
    }
    return items;
  }

  /** Host 工具 `schedule_detail`：支持触发器 ID 或回退到 `task_id` 查询并附最近 10 次运行。 */
  async getScheduleDetail(
    scheduleId: string,
  ): Promise<{ trigger: TaskTrigger; task: Task; recent_runs: TaskRun[] } | null> {
    const db = this.deps.getDb();
    const trg = await findTriggerOrFirstByTask(db, scheduleId);
    if (!trg) return null;
    const task = await getTask(db, trg.task_id);
    if (!task) return null;
    const runRows = await listTaskRunRows(db, trg.task_id);
    const recentRuns = await Promise.all(
      runRows
        .slice(0, 10)
        .map(async (r) => mapTaskRun(r, await this.deps.listArtifactRefsForRun(r.id))),
    );
    return { trigger: mapTaskTrigger(trg), task, recent_runs: recentRuns };
  }

  /** Host 工具 `schedule_create`：保留分步写入语义，每步均受运行代际 fence 保护。 */
  async createSchedule(input: {
    title: string;
    prompt: string;
    triggerKind: TriggerKind;
    cronExpr?: string;
    fireAt?: number;
    timezone: string;
    targetChannel: Channel;
    effort?: TaskEffort;
  }): Promise<{ trigger: TaskTrigger; task: Task; nextRuns: string[] }> {
    const fence = await this.deps.captureOperatingFence();
    const now = this.deps.now();
    if (input.triggerKind === "cron") {
      if (!input.cronExpr?.trim() || !isValidCron(input.cronExpr.trim())) {
        throw badRequest("cron 表达式无效");
      }
    }
    // 保持原有分步写入（非单一事务），避免改变局部失败时的任务留存语义。
    const taskRow = await this.runGuarded(fence, (tx) =>
      createTaskRow(
        tx,
        {
          kind: input.triggerKind === "once" ? "one_off" : "routine",
          title: input.title,
          prompt: input.prompt,
          status: "scheduled",
          source: input.triggerKind === "once" ? "follow_up_timer" : "routine_schedule",
          sourceChannel: input.targetChannel,
          originChannel: input.targetChannel,
          targetChannel: input.targetChannel,
          effort: input.effort ?? "medium",
          crons: input.cronExpr ? [input.cronExpr.trim()] : [],
          timezone: input.timezone,
          scheduleStatus: "active",
          once: input.triggerKind === "once",
        },
        now,
      ),
    );
    const trgRow = await this.runGuarded(fence, (tx) =>
      createTriggerRow(
        tx,
        {
          taskId: taskRow.id,
          triggerKind: input.triggerKind,
          cronExpr: input.cronExpr ?? null,
          fireAt: input.fireAt ?? null,
          timezone: input.timezone,
          targetChannel: input.targetChannel,
          enabled: true,
        },
        now,
      ),
    );
    await this.runGuarded(fence, (tx) => syncTaskScheduleSummary(tx, taskRow.id, now));
    if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();

    const nextRuns: string[] = [];
    if (input.triggerKind === "once" && trgRow.fire_at !== null) {
      nextRuns.push(new Date(trgRow.fire_at).toISOString());
    } else if (trgRow.cron_expr) {
      let cursor = now;
      for (let i = 0; i < 3; i++) {
        const next = nextRunAt(trgRow.cron_expr, new Date(cursor), trgRow.timezone);
        if (!next) break;
        nextRuns.push(new Date(next).toISOString());
        cursor = next;
      }
    }
    return {
      trigger: mapTaskTrigger(trgRow),
      task: (await getTask(this.deps.getDb(), taskRow.id))!,
      nextRuns,
    };
  }

  /** Host 工具 `schedule_update`：保留分步写入与简报同步，每步写入及回写均受 fence 保护。 */
  async updateSchedule(
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      triggerKind?: TriggerKind;
      cronExpr?: string | null;
      fireAt?: number | null;
      timezone?: string;
      enabled?: boolean;
      targetChannel?: Channel;
      effort?: TaskEffort;
    },
  ): Promise<{ trigger: TaskTrigger; task: Task } | null> {
    const fence = await this.deps.captureOperatingFence();
    const db = this.deps.getDb();
    const now = this.deps.now();
    const trg = await findTriggerOrFirstByTask(db, scheduleId);
    if (!trg) return null;
    if (patch.cronExpr !== undefined && patch.cronExpr !== null && !isValidCron(patch.cronExpr)) {
      throw badRequest("cron 表达式无效");
    }
    const taskRow = await getTaskRow(db, trg.task_id);
    if (!taskRow) return null;

    const updatedTrg = await this.runGuarded(fence, (tx) =>
      updateTriggerRow(
        tx,
        trg.id,
        {
          ...(patch.triggerKind !== undefined ? { triggerKind: patch.triggerKind } : {}),
          ...(patch.cronExpr !== undefined ? { cronExpr: patch.cronExpr } : {}),
          ...(patch.fireAt !== undefined ? { fireAt: patch.fireAt } : {}),
          ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.targetChannel !== undefined ? { targetChannel: patch.targetChannel } : {}),
        },
        now,
      ),
    );
    if (!updatedTrg) return null;

    await this.runGuarded(fence, (tx) =>
      updateTaskRow(
        tx,
        taskRow.id,
        {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.targetChannel !== undefined ? { target_channel: patch.targetChannel } : {}),
          ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        },
        now,
      ),
    );
    await this.runGuarded(fence, (tx) => syncTaskScheduleSummary(tx, taskRow.id, now));
    // 调整系统早晚简报触发器时同步回写 bot_profile 对应时刻。
    if (
      updatedTrg.cron_expr &&
      (taskRow.id === this.deps.morningBriefingTaskId ||
        taskRow.id === this.deps.eveningBriefingTaskId)
    ) {
      const parts = updatedTrg.cron_expr.trim().split(/\s+/);
      if (parts.length === 5 && /^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)) {
        const hh = parts[1]!.padStart(2, "0");
        const mm = parts[0]!.padStart(2, "0");
        const timeStr = `${hh}:${mm}`;
        const period = taskRow.id === this.deps.morningBriefingTaskId ? "morning" : "evening";
        await this.runGuarded(fence, (tx) =>
          this.deps.updateBriefingTime(period, timeStr, now, tx),
        );
      }
    }
    if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
    return {
      trigger: mapTaskTrigger(updatedTrg),
      task: (await getTask(db, taskRow.id))!,
    };
  }

  /** Host 工具 `schedule_remove`：保留系统保护、任务 ID 回退与末触发器规则，每步受 fence 保护。 */
  async removeSchedule(
    scheduleId: string,
  ): Promise<{ ok: boolean; reason?: "not_found" | "is_system" }> {
    const fence = await this.deps.captureOperatingFence();
    const db = this.deps.getDb();
    const now = this.deps.now();
    const trg = await getTriggerRow(db, scheduleId);
    let taskRow = trg ? await getTaskRow(db, trg.task_id) : null;
    if (!trg) {
      // 删除入口按任务 ID 独立回退，避免误删他任务首个触发器。
      taskRow = await getTaskRow(db, scheduleId);
      if (!taskRow) return { ok: false, reason: "not_found" };
      if (taskRow.is_system === 1) return { ok: false, reason: "is_system" };
      const deleted = await this.runGuarded(fence, (tx) => deleteTaskRow(tx, taskRow!.id, now));
      if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
      return { ok: deleted, ...(deleted ? {} : { reason: "not_found" as const }) };
    }
    if (taskRow?.is_system === 1) {
      return { ok: false, reason: "is_system" };
    }
    const deleted = await this.runGuarded(fence, (tx) => deleteTriggerRow(tx, trg.id));
    if (taskRow) {
      const remaining = await listTriggersForTask(db, taskRow.id);
      if (remaining.length === 0 && taskRow.kind === "routine") {
        await this.runGuarded(fence, (tx) => deleteTaskRow(tx, taskRow!.id, now));
      } else {
        await this.runGuarded(fence, (tx) => syncTaskScheduleSummary(tx, taskRow!.id, now));
      }
    }
    if (await this.deps.isFenceActive(fence)) await this.deps.syncAlarm();
    return { ok: deleted, ...(deleted ? {} : { reason: "not_found" as const }) };
  }
}
