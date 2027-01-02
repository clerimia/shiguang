import type {
  AcceptedResponse,
  CreateTaskRequest,
  SuccessResponse,
  Task,
  TaskDetail,
  TaskListQuery,
  TaskReplyRequest,
  UpdateTaskRequest,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const tasksApi = {
  /* Unified Tasks & Routines */
  listTasks: (filter: TaskListQuery = {}) =>
    request<{ tasks: Task[] }>(
      `/api/tasks${qs({ kind: filter.kind, status: filter.status, source: filter.source })}`,
    ),
  createTask: (input: CreateTaskRequest) =>
    request<Task>("/api/tasks", { method: "POST", body: input }),
  taskDetail: (id: string) => request<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
  updateTask: (id: string, input: UpdateTaskRequest) =>
    request<Task>(`/api/tasks/${encodeURIComponent(id)}`, { method: "PATCH", body: input }),
  deleteTask: (id: string) =>
    request<SuccessResponse>(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  replyTask: (
    id: string,
    input: Omit<TaskReplyRequest, "strategy"> & { strategy?: TaskReplyRequest["strategy"] },
  ) =>
    request<AcceptedResponse>(`/api/tasks/${encodeURIComponent(id)}/reply`, {
      method: "POST",
      body: input,
    }),
  cancelTask: (id: string) =>
    request<{ ok: boolean; status: string }>(`/api/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    }),
  runTask: (id: string) =>
    request<AcceptedResponse>(`/api/tasks/${encodeURIComponent(id)}/run`, { method: "POST" }),
};
