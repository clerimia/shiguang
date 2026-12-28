import type { SqliteDatabase, SqliteExecutor } from "../sqlite";

export async function bindMemoryImport(
  db: SqliteExecutor,
  notePath: string,
  originalKey: string,
): Promise<void> {
  await db.run(
    `INSERT INTO memory_import_sources (note_path, original_key) VALUES (?, ?)`,
    notePath,
    originalKey,
  );
}

export async function getMemoryImportSource(
  db: SqliteExecutor,
  notePath: string,
): Promise<string | undefined> {
  const row = await db.get<{ original_key: string }>(
    `SELECT original_key FROM memory_import_sources WHERE note_path = ?`,
    notePath,
  );
  return row?.original_key;
}

export function memoryImportRequestId(run: { id: string; dedupe_key: string | null }): string {
  return run.dedupe_key ?? `task-run:${run.id}`;
}

/** Only at process startup, before the harness or task scheduler resumes. */
export async function recoverUnsubmittedMemoryImports(
  db: SqliteDatabase,
  hasSubmission: (conversationId: number, requestId: string) => Promise<boolean>,
  now: number,
): Promise<boolean> {
  const running = await db.all<{
    id: string;
    task_id: string;
    dedupe_key: string | null;
    conversation_id: number | null;
  }>(
    `SELECT id, task_id, dedupe_key, conversation_id FROM task_runs
      WHERE execution_scope = 'memory_import' AND status = 'running'`,
  );
  for (const run of running) {
    if (
      run.conversation_id !== null &&
      (await hasSubmission(run.conversation_id, memoryImportRequestId(run)))
    ) {
      continue;
    }
    await db.transaction(async (tx) => {
      await tx.run(
        `UPDATE task_runs SET status = 'queued', conversation_id = NULL, updated_at = MAX(updated_at, ?)
          WHERE id = ? AND status = 'running'`,
        now,
        run.id,
      );
      await tx.run(
        `UPDATE tasks SET status = 'queued', updated_at = MAX(updated_at, ?)
          WHERE id = ? AND status = 'running'`,
        now,
        run.task_id,
      );
    });
  }
  return Boolean(
    await db.get<{ id: string }>(
      `SELECT id FROM task_runs WHERE execution_scope = 'memory_import' AND status = 'queued' LIMIT 1`,
    ),
  );
}
