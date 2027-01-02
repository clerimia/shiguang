import type { Task, TaskKind, TaskSource, TaskStatus } from "@shiguang/shared";
import {
  getTaskRow,
  INTERNAL_ANCHOR_TASK_IDS,
  mapTask,
  type TaskRow,
} from "../../durable/repos/tasks";
import {
  listTriggersByTaskMap,
  listTriggersForTask,
  mapTaskTrigger,
} from "../../durable/repos/triggers";
import type { SqliteExecutor, SqliteValue } from "../../durable/sqlite";

/** 查询单个任务并聚合其全部触发器投影。 */
export const getTask = async (db: SqliteExecutor, id: string): Promise<Task | null> => {
  const row = await getTaskRow(db, id);
  if (!row) return null;
  const triggers = (await listTriggersForTask(db, id)).map(mapTaskTrigger);
  return mapTask(row, triggers);
};

/** 按筛选条件查询非内部锚点任务并批量聚合触发器投影。 */
export const listTasks = async (
  db: SqliteExecutor,
  filter: { kind?: TaskKind; status?: TaskStatus; source?: TaskSource; query?: string } = {},
): Promise<Task[]> => {
  const placeholders = INTERNAL_ANCHOR_TASK_IDS.map(() => "?").join(", ");
  const clauses: string[] = [`id NOT IN (${placeholders})`];
  const params: SqliteValue[] = [...INTERNAL_ANCHOR_TASK_IDS];
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.source) {
    clauses.push("source = ?");
    params.push(filter.source);
  }
  if (filter.query?.trim()) {
    const like = `%${filter.query.trim().replaceAll(/[%_\\]/g, "\\$&")}%`;
    clauses.push(`(title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')`);
    params.push(like, like);
  }
  const [rows, triggerMap] = await Promise.all([
    db.all<TaskRow>(
      `SELECT * FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, created_at DESC`,
      ...params,
    ),
    listTriggersByTaskMap(db),
  ]);
  return rows.map((row) => mapTask(row, (triggerMap.get(row.id) ?? []).map(mapTaskTrigger)));
};
