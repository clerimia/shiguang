import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getTask } from "../src/domains/task";
import {
  cancelActiveTaskRuns,
  countActiveTasks,
  createTaskRow,
  createTaskRunRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  listTaskRunRows,
  mapTask,
  mapTaskRun,
  updateTaskRow,
  markTaskRunSkipped,
  recordRunConclusion,
  reopenTaskRun,
  reopenWaitingRun,
  updateTaskRunStatus,
} from "../src/durable/repos/tasks";
import {
  advanceTriggerAfterFire,
  createTriggerRow,
  getTriggerRow,
  syncTaskScheduleSummary,
  updateTriggerRow,
} from "../src/durable/repos/triggers";
import { listArtifactRefsForRun, publishArtifactRecord } from "../src/durable/repos/artifacts";
import type { SqliteDatabase } from "../src/durable/sqlite";
import type { Env } from "../src/env";

const NOW = Date.parse("2026-12-18T04:00:00.000Z");
const result = { kind: "success", summary: "本次已完成" } as const;

const withRoutine = (
  check: (db: SqliteDatabase, taskId: string, triggerId: string) => Promise<void>,
) => {
  const hub = (env as unknown as Env).USER_HUB;
  return runInDurableObject(hub.get(hub.newUniqueId()), async (instance, state) => {
    await instance.bootstrap();
    const db = new DurableObjectSqliteDatabase(state.storage);
    const task = await createTaskRow(
      db,
      { kind: "routine", title: "每日整理", prompt: "整理当天记录", crons: ["0 9 * * *"] },
      NOW,
    );
    const trigger = await createTriggerRow(
      db,
      {
        taskId: task.id,
        triggerKind: "cron",
        cronExpr: "0 9 * * *",
        timezone: "Asia/Shanghai",
        enabled: true,
        nextFireAt: NOW + 1000,
      },
      NOW,
    );
    await syncTaskScheduleSummary(db, task.id, NOW);
    await check(db, task.id, trigger.id);
  });
};

describe("Task projection from the latest Run (RFC-0004)", () => {
  it("freezes source revisions on enqueue and separates prior, published and cumulative refs", () =>
    withRoutine(async (db, taskId) => {
      const input = { title: "交付", type: "document", contentText: "a", sizeBytes: 1 } as const;
      const first = await publishArtifactRecord(db, input, NOW);
      const artifactId = first.artifact.id;
      const append = { ...input, artifactId, baseVersion: 1, expectedCurrentVersion: 1 };
      const prior = [{ artifact_id: artifactId, version: 1 }];
      const updated = await updateTaskRow(db, taskId, { source_artifact_refs: prior }, NOW);
      expect(updated ? mapTask(updated).source_artifact_refs : undefined).toEqual(prior);
      const { run } = await enqueueTaskRunIdempotent(db, { taskId, dedupeKey: "pinned" }, NOW);
      await updateTaskRow(db, taskId, { source_artifact_refs: [] }, NOW + 1);
      const repeated = await enqueueTaskRunIdempotent(db, { taskId, dedupeKey: "pinned" }, NOW + 1);
      expect(repeated.inserted).toBe(false);
      expect(mapTaskRun(repeated.run)).toMatchObject({
        prior_artifact_refs: prior,
        artifact_refs: [],
      });
      await updateTaskRunStatus(db, run.id, "running", NOW + 2);
      await publishArtifactRecord(db, { ...append, taskId, runId: run.id }, NOW + 3);
      await publishArtifactRecord(
        db,
        { ...append, taskId, runId: run.id, expectedCurrentVersion: 2 },
        NOW + 4,
      );
      const outputs = [2, 3].map((version) => ({ artifact_id: artifactId, version }));
      const saved = (await getTaskRunRow(db, run.id))!;
      expect(mapTaskRun(saved)).toMatchObject({
        prior_artifact_refs: prior,
        artifact_refs: outputs,
      });
      expect(JSON.parse(saved.published_artifact_refs_json)).toEqual(outputs);
      expect(await listArtifactRefsForRun(db, run.id)).toEqual(outputs);
      await updateTaskRunStatus(db, run.id, "done", NOW + 5);
      expect(await reopenTaskRun(db, run.id, NOW + 6)).toBe(true);
      const reopened = (await getTaskRunRow(db, run.id))!;
      expect(JSON.parse(reopened.published_artifact_refs_json)).toEqual([]);
      expect(mapTaskRun(reopened).artifact_refs).toEqual(outputs);
    }));

  it("keeps execution state separate from advancing, pausing and ending a trigger", () =>
    withRoutine(async (db, taskId, triggerId) => {
      const run = await createTaskRunRow(db, { taskId, sessionKind: "task" }, NOW);
      await advanceTriggerAfterFire(db, triggerId, NOW + 2000, NOW, false);
      await syncTaskScheduleSummary(db, taskId, NOW);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "running",
        next_run_at: NOW + 2000,
      });

      await updateTaskRunStatus(db, run.id, "waiting", NOW + 1);
      await updateTriggerRow(db, triggerId, { enabled: false }, NOW + 2);
      await syncTaskScheduleSummary(db, taskId, NOW + 2);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "waiting",
        schedule_status: "paused",
        next_run_at: null,
      });

      await updateTriggerRow(
        db,
        triggerId,
        { triggerKind: "once", enabled: true, fireAt: NOW + 3000 },
        NOW + 3,
      );
      await advanceTriggerAfterFire(db, triggerId, null, NOW + 4, true);
      await syncTaskScheduleSummary(db, taskId, NOW + 4);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "waiting",
        completed_at: null,
        schedule_status: "ended",
        next_run_at: null,
      });
      expect((await getTriggerRow(db, triggerId))?.enabled).toBe(0);
      expect(await reopenWaitingRun(db, run.id, NOW + 5)).toBe(true);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "running",
        schedule_status: "ended",
      });
    }));

  it("clears the prior result on launch and retains it in Run history", () =>
    withRoutine(async (db, taskId) => {
      const input = { taskId, sessionKind: "task" } as const;
      const first = await createTaskRunRow(db, input, NOW);
      await recordRunConclusion(db, first.id, result, NOW);
      await updateTaskRunStatus(db, first.id, "done", NOW);
      expect(await getTask(db, taskId)).toMatchObject({
        latest_conclusion: result,
        has_unseen_result: true,
      });

      const next = await createTaskRunRow(db, { ...input, status: "queued" }, NOW);
      expect(await getTask(db, taskId)).toMatchObject({
        latest_run_id: next.id,
        status: "queued",
        latest_conclusion: null,
        has_unseen_result: false,
      });
      expect((await getTaskRow(db, taskId))?.completed_at).toBeNull();
      expect(await listTaskRunRows(db, taskId)).toMatchObject([
        { id: next.id },
        { id: first.id, conclusion_json: JSON.stringify(result) },
      ]);
    }));

  it("does not overwrite latest active Run status when a duplicate trigger Run is skipped", () =>
    withRoutine(async (db, taskId, triggerId) => {
      const active = await createTaskRunRow(
        db,
        { taskId, sessionKind: "task", status: "running" },
        NOW,
      );
      const { inserted, run: skipped } = await enqueueTaskRunIdempotent(
        db,
        { taskId, triggerId, dedupeKey: `trg:${triggerId}:dup`, status: "queued" },
        NOW + 1,
      );
      expect(inserted).toBe(true);
      await markTaskRunSkipped(db, skipped.id, "overlap", NOW + 2);
      expect((await getTaskRunRow(db, skipped.id))?.status).toBe("skipped");
      expect(await getTaskRow(db, taskId)).toMatchObject({
        latest_run_id: active.id,
        status: "running",
      });
    }));

  it("does not project an older approval, late failure or conclusion onto the latest Run", () =>
    withRoutine(async (db, taskId) => {
      const input = { taskId, sessionKind: "task", status: "waiting" } as const;
      const older = await createTaskRunRow(db, input, NOW);
      const latest = await createTaskRunRow(db, input, NOW + 1);
      expect(await reopenWaitingRun(db, older.id, NOW + 2)).toBe(true);
      expect((await getTask(db, taskId))?.status).toBe("waiting");
      await recordRunConclusion(db, latest.id, result, NOW + 3);
      await updateTaskRunStatus(db, latest.id, "done", NOW + 3);
      const snapshot = await getTaskRow(db, taskId);
      const failure = { kind: "failed", summary: "上次失败" } as const;
      await recordRunConclusion(db, older.id, failure, NOW + 4);
      await updateTaskRunStatus(db, older.id, "failed", NOW + 4);
      expect(await getTaskRunRow(db, older.id)).toMatchObject({
        status: "failed",
        conclusion_json: JSON.stringify(failure),
      });
      expect(await getTaskRow(db, taskId)).toEqual(snapshot);
    }));

  it("supports reopening a done run in place and clearing completion state", () =>
    withRoutine(async (db, taskId) => {
      const run = await createTaskRunRow(db, { taskId, sessionKind: "task" }, NOW);
      await recordRunConclusion(db, run.id, result, NOW + 1);
      await updateTaskRunStatus(db, run.id, "done", NOW + 1);
      expect(await reopenTaskRun(db, run.id, NOW + 2)).toBe(true);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "running",
        completed_at: null,
        latest_conclusion_json: null,
      });
    }));

  it("cancels active Runs even when a newer Run is done, without relabelling its result", () =>
    withRoutine(async (db, taskId) => {
      const input = { taskId, sessionKind: "task" } as const;
      const first = await createTaskRunRow(db, { ...input, status: "queued" }, NOW);
      const second = await createTaskRunRow(db, { ...input, status: "waiting" }, NOW + 1);
      const latest = await createTaskRunRow(db, input, NOW + 2);
      await recordRunConclusion(db, latest.id, result, NOW + 3);
      await updateTaskRunStatus(db, latest.id, "done", NOW + 3);
      const snapshot = await getTaskRow(db, taskId);
      expect(await countActiveTasks(db)).toBe(1);
      const cancelled = await cancelActiveTaskRuns(db, taskId, NOW + 4);
      expect(new Set(cancelled.map((run) => run.id))).toEqual(new Set([first.id, second.id]));
      expect(await countActiveTasks(db)).toBe(0);
      expect(await cancelActiveTaskRuns(db, taskId, NOW + 5)).toEqual([]);
      expect(await getTaskRow(db, taskId)).toEqual(snapshot);
    }));

  it("keeps a cancelled Run terminal despite late callbacks and leaves future triggers intact", () =>
    withRoutine(async (db, taskId) => {
      const run = await createTaskRunRow(db, { taskId, sessionKind: "task" }, NOW);
      await cancelActiveTaskRuns(db, taskId, NOW + 1);
      await recordRunConclusion(db, run.id, result, NOW + 2);
      await updateTaskRunStatus(db, run.id, "failed", NOW + 2);
      expect(await getTaskRow(db, taskId)).toMatchObject({
        status: "cancelled",
        schedule_status: "active",
        completed_at: NOW + 1,
        latest_conclusion_json: null,
      });
      expect((await getTaskRunRow(db, run.id))?.status).toBe("cancelled");
    }));
});
