import type { SqliteDatabase, SqliteExecutor } from "../../durable/sqlite";

// 原件由导入事务绑定，不能从用户后来编辑的正文重新推断。
export const importSourceKey = (path: string) => `memory_import_source:${path}`;

/** 仅在调度器与会话恢复前调用。已提交的会话由运行时接管，不能重复入队。 */
export async function recoverUnsubmittedMemoryImports(
  db: SqliteDatabase,
  hasSubmission: (conversationId: number, requestId: string) => Promise<boolean>,
  active: (tx: SqliteExecutor) => Promise<boolean>,
  now: number,
): Promise<void> {
  const running = await db.all<{
    id: string;
    task_id: string;
    dedupe_key: string | null;
    conversation_id: number | null;
  }>(
    `SELECT r.id, r.task_id, r.dedupe_key, r.conversation_id FROM task_runs r
      JOIN tasks t ON t.id = r.task_id
      WHERE r.status = 'running' AND t.status IN ('queued', 'running')
        AND (r.trigger_source = 'memory_import' OR t.source = 'memory_import')`,
  );
  for (const run of running) {
    if (
      run.conversation_id !== null &&
      (await hasSubmission(run.conversation_id, run.dedupe_key ?? `task-run:${run.id}`))
    )
      continue;
    await db.transaction(async (tx) => {
      if (!(await active(tx))) return;
      const changed = await tx.runCounted(
        `UPDATE task_runs SET status = 'queued', conversation_id = NULL, updated_at = MAX(updated_at, ?)
          WHERE id = ? AND status = 'running' AND conversation_id IS ?`,
        now,
        run.id,
        run.conversation_id,
      );
      if (changed === 1)
        await tx.run(
          `UPDATE tasks SET status = 'queued', updated_at = MAX(updated_at, ?)
          WHERE id = ? AND status = 'running'`,
          now,
          run.task_id,
        );
    });
  }
}
