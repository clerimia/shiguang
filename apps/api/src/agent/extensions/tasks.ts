import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineExtension,
  GenerationTask,
  hook,
  type Extension,
} from "@earendil-works/pi-durable";
import type {
  ArtifactRef,
  Channel,
  MessageLineage,
  MessagePart,
  OutboxMessage,
  ProductionKind,
  RunConclusion,
  RunOutcome,
  TaskRunStatus,
} from "@shiguang/shared";
import type { DreamingProgress } from "../../domains/daily";
import { createScheduleTools, type ScheduleToolsHost } from "./schedule-tools";
import {
  extractAssistantText,
  readActiveRunInputs,
  readMeta,
  resolveLineageFromInputs,
  ShiguangRunBufferDoc,
} from "./shared";
import { createTaskTools, type TaskToolsHost } from "./task-tools";

export interface TaskExtensionHost extends TaskToolsHost, ScheduleToolsHost {
  onTaskRunFinished(payload: {
    taskId: string;
    runId: string;
    title: string;
    status: TaskRunStatus;
    conclusion: RunConclusion;
    publishedArtifactRefs: ArtifactRef[];
    originChannel: Channel;
    targetChannel: Channel;
    isScheduled: boolean;
    hasQuestion: boolean;
    now: number;
  }): Promise<void>;

  /* Outbox & Status Sync */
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
  saveTaskConclusion(runId: string, conclusion: RunConclusion, now: number): Promise<void>;
  syncTaskParts(taskId: string): Promise<void>;
  recordRunTrace(input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
    triggerSource: string;
    batchedEventCount: number;
    stepsCount: number;
    durationMs: number;
    tokensUsed: number;
    outcome: RunOutcome;
    productionKind: ProductionKind | null;
    now: number;
  }): Promise<void>;
  confirmDreamingBatch(batch: DreamingProgress, now: number): Promise<void>;
  notifyDreamingCompleted(runId: string): Promise<void>;
}

export const TASK_TOOL_NAMES = [
  "task_start",
  "task_list",
  "task_get",
  "task_update",
  "task_cancel",
  "schedule_list",
  "schedule_get",
  "schedule_create",
  "schedule_update",
  "schedule_remove",
  "send_message",
  "report_result",
] as const;

export const createTaskExtension = (host: TaskExtensionHost): Extension => {
  const taskTools = createTaskTools(host);
  const scheduleTools = createScheduleTools(host);

  const lifecycleHooks = hook(GenerationTask, {
    afterRun: async (run, api, context) => {
      const meta = await readMeta(api, context);
      const buf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const activeBuf = buf && buf.runKey === String(run.first) ? buf : undefined;

      const { inputs, callbacks, assistantSteps, tokensUsed } = await readActiveRunInputs(
        api,
        Number(run.first),
        Number(run.last),
        context,
      );
      const {
        lineage,
        sourceMomentIds,
        sourceArtifactRefs,
        batchedCount: inputCount,
      } = resolveLineageFromInputs(meta, inputs, true);
      const batchedCount = Math.max(inputCount, inputs.length + callbacks.length);

      let conclusion: RunConclusion;
      if (activeBuf?.conclusion) {
        conclusion = {
          kind: activeBuf.conclusion.kind,
          summary: activeBuf.conclusion.summary,
          ...(activeBuf.conclusion.user_facing_message
            ? { user_facing_message: activeBuf.conclusion.user_facing_message }
            : {}),
        };
      } else {
        const answerEntry = await api.entry(AssistantEntry, run.answer, context);
        const spoken = extractAssistantText(
          answerEntry?.model?.[0] as AssistantMessage | undefined,
        ).trim();
        conclusion = spoken
          ? { kind: "success", summary: spoken, user_facing_message: spoken }
          : { kind: "success", summary: "本轮没有产生结论。" };
      }

      const now = api.now();
      const startedAt = activeBuf?.startedAt || inputs[0]?.created_at || now;
      const durationMs = Math.max(0, now - startedAt);
      const traceId = `run_${Number(api.conversationId)}_${Number(run.first)}`;
      const runAnswerId = `${Number(api.conversationId)}:${Number(run.answer)}`;

      if (meta.kind === "dreaming") {
        await host.saveTaskConclusion(meta.runId, conclusion, now);
        await host.updateRunStatus(meta.runId, "done", now);
        await host.recordRunTrace({
          id: traceId,
          sessionId: meta.sessionId,
          taskId: meta.taskId,
          runId: meta.runId,
          triggerSource: "dreaming",
          batchedEventCount: 0,
          stepsCount: assistantSteps,
          durationMs,
          tokensUsed,
          outcome: "silent",
          productionKind: conclusion.kind,
          now,
        });
        if (meta.dreamingProgress && conclusion.kind === "success") {
          await host.confirmDreamingBatch(meta.dreamingProgress, now);
        }
        await host.notifyDreamingCompleted(meta.runId);
        await host.onTaskRunFinished({
          taskId: meta.taskId,
          runId: meta.runId,
          title: meta.title,
          status: "done",
          conclusion,
          publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
          originChannel: meta.sourceChannel,
          targetChannel: meta.targetChannel,
          isScheduled: true,
          hasQuestion: false,
          now,
        });
        return;
      }

      const userFacing = conclusion.user_facing_message?.trim() ?? "";
      const bufferedParts = (activeBuf?.parts ?? []) as MessagePart[];
      const hasQuestion = meta.kind === "task" && bufferedParts.some((p) => p.type === "question");
      const parts: MessagePart[] = [];
      if (userFacing) {
        parts.push(
          copyJson({
            type: "text",
            text: userFacing,
            ...(sourceMomentIds.length > 0 ? { source_moment_ids: sourceMomentIds } : {}),
            ...(sourceArtifactRefs.length ? { source_artifact_refs: sourceArtifactRefs } : {}),
          }) as MessagePart,
        );
      }
      parts.push(...bufferedParts);

      if (meta.kind === "task") {
        if (parts.length > 0) {
          await host.postOutboxMessage({
            channel: `task:${meta.taskId}`,
            sourceChannel: meta.targetChannel,
            parts,
            notified: false,
            isFinal: !hasQuestion,
            lineage,
            runAnswerId,
          });
        }
        if (hasQuestion) {
          const questionParts = bufferedParts.filter((p) => p.type === "question");
          const projectedParts: MessagePart[] = userFacing
            ? [copyJson({ type: "text", text: userFacing }) as MessagePart, ...questionParts]
            : questionParts;
          await host.postOutboxMessage({
            channel: `chat:${meta.targetChannel}`,
            sourceChannel: meta.targetChannel,
            parts: projectedParts,
            notified: true,
            isFinal: false,
            lineage: { ...lineage, source_channel: meta.targetChannel, is_final: false },
            runAnswerId: `${runAnswerId}:chat`,
          });
          await host.saveTaskConclusion(meta.runId, conclusion, now);
          await host.updateRunStatus(meta.runId, "waiting", now);
          await host.syncTaskParts(meta.taskId);
          await host.onTaskRunFinished({
            taskId: meta.taskId,
            runId: meta.runId,
            title: meta.title,
            status: "waiting",
            conclusion,
            publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
            originChannel: meta.sourceChannel,
            targetChannel: meta.targetChannel,
            isScheduled: meta.isScheduled,
            hasQuestion: true,
            now,
          });
        } else {
          await host.saveTaskConclusion(meta.runId, conclusion, now);
          await host.updateRunStatus(meta.runId, "done", now);
          await host.syncTaskParts(meta.taskId);
          await host.onTaskRunFinished({
            taskId: meta.taskId,
            runId: meta.runId,
            title: meta.title,
            status: "done",
            conclusion,
            publishedArtifactRefs: activeBuf?.publishedArtifactRefs ?? [],
            originChannel: meta.sourceChannel,
            targetChannel: meta.targetChannel,
            isScheduled: meta.isScheduled,
            hasQuestion: false,
            now,
          });
        }
      } else {
        const notified =
          meta.inTimeline ||
          (meta.notifyToTimeline &&
            (Boolean(userFacing) ||
              lineage.trigger_source === "memory_import" ||
              bufferedParts.some((p) => p.type === "artifact")));
        if (parts.length > 0) {
          await host.postOutboxMessage({
            channel: meta.channel,
            sourceChannel: lineage.source_channel,
            parts,
            notified,
            isFinal: true,
            lineage,
            runAnswerId,
          });
        }
      }

      await host.recordRunTrace({
        id: traceId,
        sessionId: meta.sessionId,
        taskId: meta.kind === "task" ? meta.taskId : null,
        runId: meta.runId || null,
        triggerSource: meta.triggerSource,
        batchedEventCount: batchedCount,
        stepsCount: assistantSteps,
        durationMs,
        tokensUsed,
        outcome: userFacing || hasQuestion ? "sent" : "silent",
        productionKind: conclusion.kind,
        now,
      });
    },
  });

  return defineExtension({
    name: "shiguang.tasks",
    tools: [...taskTools, ...scheduleTools],
    hooks: [lifecycleHooks],
  });
};
