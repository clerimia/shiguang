import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  configure,
  LiveDoc,
  type Conversation,
  type ConversationId,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  newId,
  type ArtifactRef,
  type Channel,
  type TaskRunStatus,
  type TaskStatus,
} from "@shiguang/shared";
import {
  ShiguangSessionMetaDoc,
  TaskCallbackEntry,
  type ShiguangTaskCallbackData,
} from "../agent/extensions/shared";
import type { TaskExtensionHost } from "../agent/extensions/tasks";
import type { profileFor } from "../agent/profile";
import { getChannelRootSpec } from "../channels";
import { cancelActiveTaskRuns, getTaskRow, markTaskRunCallbackDelivered } from "./repos/tasks";
import type { SqliteDatabase } from "./sqlite";
import type { SchedulerGuard } from "./task-scheduler";

export interface TaskCoordinatorDeps {
  db: SqliteDatabase;
  harness: Harness;
  now(): number;
  timezone: string;
  guard?: SchedulerGuard;
  ensureChannelRoot(
    channel: Channel,
  ): Promise<{ conv: Conversation; taskId: string; runId: string; outboxChannel: string }>;
  resolveRootConfig(): Promise<{
    profile: ReturnType<typeof profileFor>;
    agentChange: Parameters<typeof configure>[2];
  }>;
  syncAlarm(force?: boolean): Promise<void>;
  syncAlarmAfterRun(): void;
  drainTasks(): Promise<unknown>;
  listPendingApprovalsForSession(sessionId: string): Promise<Array<{ id: string }>>;
  rejectApproval(id: string, now: number): Promise<unknown>;
  listWaitingBrowserHandoffsForSession(sessionId: string): Promise<Array<{ id: string }>>;
  settleBrowserHandoff(id: string, status: "cancelled", now: number): Promise<unknown>;
  syncTaskParts(id: string): Promise<void>;
}

export class TaskCoordinator {
  constructor(private readonly deps: TaskCoordinatorDeps) {}

  async cancel(id: string): Promise<{ cancelledRuns: number; status: TaskStatus | null }> {
    const now = this.deps.now();
    const runRows = await cancelActiveTaskRuns(this.deps.db, id, now);
    if (!runRows.length) {
      const existing = await getTaskRow(this.deps.db, id);
      return { cancelledRuns: 0, status: existing?.status ?? null };
    }
    for (const run of runRows) {
      if (run.conversation_id !== null) {
        const conv = await this.deps.harness.conversation(
          run.conversation_id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        await conv?.abort(BACKGROUND_CONTEXT);
      }
    }
    for (const approval of await this.deps.listPendingApprovalsForSession(id)) {
      await this.deps.rejectApproval(approval.id, now);
    }
    for (const handoff of await this.deps.listWaitingBrowserHandoffsForSession(id)) {
      await this.deps.settleBrowserHandoff(handoff.id, "cancelled", now);
    }
    await this.deps.syncTaskParts(id);
    const updated = await getTaskRow(this.deps.db, id);
    return { cancelledRuns: runRows.length, status: updated?.status ?? "cancelled" };
  }
  async deliverCallback(payload: {
    taskId: string;
    runId: string;
    title: string;
    status: TaskRunStatus;
    summary: string;
    userFacingMessage: string | null;
    publishedArtifactRefs: ArtifactRef[];
    originChannel: Channel;
    targetChannel: Channel;
    isScheduled: boolean;
    now: number;
    guardToken?: unknown;
  }): Promise<"steer" | "followUp"> {
    const guard = this.deps.guard;
    const token =
      payload.guardToken !== undefined ? payload.guardToken : guard ? await guard.capture() : null;
    if (guard && (token === null || !(await guard.isActive(token)))) return "followUp";
    const { conv, taskId, runId, outboxChannel } = await this.deps.ensureChannelRoot(
      payload.targetChannel,
    );
    if (guard && !(await guard.isActive(token))) return "followUp";
    const live = await this.deps.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT);
    const pausedOnApproval = Boolean(live?.tools?.some((t) => t.status === "sleeping"));
    const isBusy = Boolean(live?.run) && !pausedOnApproval;
    // Paused on approval -> queue silently via followUp (never interrupt approval).
    // Busy -> steer into the next model turn boundary.
    // Idle -> wake root session via followUp (natural batching if multiple finish together).
    const whenBusy: "steer" | "followUp" = pausedOnApproval
      ? "followUp"
      : isBusy
        ? "steer"
        : "followUp";

    const cbData: ShiguangTaskCallbackData = {
      task_id: payload.taskId,
      run_id: payload.runId,
      title: payload.title,
      status: payload.status,
      summary: payload.summary,
      user_facing_message: payload.userFacingMessage,
      published_artifact_refs: payload.publishedArtifactRefs,
      origin_channel: payload.originChannel,
      target_channel: payload.targetChannel,
      is_scheduled: payload.isScheduled,
      created_at: payload.now,
    };
    const modelLines = [
      `[后台任务回执] ${payload.title} (task_id=${payload.taskId}, run_id=${payload.runId}) · 状态：${payload.status}`,
      `摘要：${payload.summary}`,
      payload.userFacingMessage ? `结论：${payload.userFacingMessage}` : "",
      payload.publishedArtifactRefs.length > 0
        ? `已发布产出物：${payload.publishedArtifactRefs.map((r) => `${r.artifact_id} v${r.version}`).join(", ")}`
        : "",
      "请结合上下文简洁告知用户或继续后续安排。",
    ].filter(Boolean);

    const { profile, agentChange } = await this.deps.resolveRootConfig();
    if (guard && !(await guard.isActive(token))) return "followUp";
    const requestId = `task-cb:${payload.runId}:${payload.status}`;

    await this.deps.syncAlarm(true);
    if (guard && !(await guard.isActive(token))) return "followUp";
    const inserted = await this.deps.harness.commit(async (tx) => {
      const existing = await tx.submissionByRequest(conv.id, requestId);
      if (existing) return false;
      await conv.admit(tx, {
        type: "input",
        requestId,
        content: modelLines.join("\n"),
        whenBusy,
        entry: {
          kind: TaskCallbackEntry.kind,
          data: copyJson(cbData, { omitUndefinedProperties: true }),
        },
      });
      if (!pausedOnApproval && !isBusy) {
        await configure(tx, conv.id, agentChange);
        const meta = await tx.doc(ShiguangSessionMetaDoc, conv.id);
        meta.sessionId = taskId;
        meta.taskId = taskId;
        meta.runId = runId;
        meta.kind = "channel_root";
        meta.title = getChannelRootSpec(payload.targetChannel).title;
        meta.channel = outboxChannel;
        meta.sourceChannel = payload.targetChannel;
        meta.targetChannel = payload.targetChannel;
        meta.inTimeline = true;
        meta.notifyToTimeline = true;
        meta.turnId = newId("turn");
        meta.triggerType = "background_task";
        meta.triggerSource = `task_callback:${payload.taskId}`;
        meta.originMessageId = null;
        meta.profileModelTier = profile.model_tier;
        meta.profileCostTier = profile.cost_tier;
        meta.toolSet = profile.tool_set;
        meta.timezone = this.deps.timezone;
      }
      return true;
    }, BACKGROUND_CONTEXT);

    if (guard) {
      const marked = await guard.runIfActive(token, (tx) =>
        markTaskRunCallbackDelivered(tx, payload.runId, payload.now),
      );
      if (!marked.ok) return whenBusy;
    } else {
      await markTaskRunCallbackDelivered(this.deps.db, payload.runId, payload.now);
    }
    if (inserted && !pausedOnApproval && (!guard || (await guard.isActive(token)))) {
      this.deps.syncAlarmAfterRun();
    }
    return whenBusy;
  }

  async finish(payload: Parameters<TaskExtensionHost["onTaskRunFinished"]>[0]): Promise<void> {
    const guard = this.deps.guard;
    const token = guard ? await guard.capture() : null;
    if (guard && token === null) return;
    const shouldDeliver =
      !payload.hasQuestion &&
      (payload.isScheduled
        ? Boolean(payload.conclusion.user_facing_message?.trim()) ||
          payload.publishedArtifactRefs.length > 0 ||
          payload.status === "failed"
        : payload.status === "done" ||
          payload.status === "failed" ||
          payload.status === "cancelled");

    if (shouldDeliver) {
      await this.deliverCallback({
        taskId: payload.taskId,
        runId: payload.runId,
        title: payload.title,
        status: payload.status,
        summary: payload.conclusion.summary,
        userFacingMessage: payload.conclusion.user_facing_message ?? null,
        publishedArtifactRefs: payload.publishedArtifactRefs,
        originChannel: payload.originChannel,
        targetChannel: payload.targetChannel,
        isScheduled: payload.isScheduled,
        now: payload.now,
        guardToken: token,
      });
    }

    if (guard && !(await guard.isActive(token))) return;
    await this.deps.drainTasks();
    if (guard && !(await guard.isActive(token))) return;
    await this.deps.syncAlarm();
  }
}
