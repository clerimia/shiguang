import type {
  AcceptedResponse,
  ApprovalResolveRequest,
  Bootstrap,
  BriefingListResponse,
  ChatHistoryResponse,
  ChatSendRequest,
  Companion,
  CompanionDiary,
  CompanionUpdate,
  CorridorAtom,
  CorridorListResponse,
  CorridorThread,
  CreateAtomRequest,
  CreateTaskRequest,
  DailyBriefing,
  DiaryListResponse,
  DiaryUpdateRequest,
  InspectorOverview,
  MemoryFile,
  MemoryTree,
  OutboxMessage,
  ProfileSettings,
  ProfileSettingsResponse,
  Routine,
  RoutineCreateRequest,
  RoutineDetail,
  RoutineSetupSession,
  RoutineUpdateRequest,
  Task,
  TaskDetail,
  TaskReplyRequest,
  TaskSource,
  TaskStatus,
  UpdateAtomRequest,
} from "@shiguang/shared";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

interface RequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
}

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (handler: (() => void) | null) => {
  onUnauthorized = handler;
};

const request = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const { body, headers, ...rest } = options;
  const isForm = body instanceof FormData;
  const response = await fetch(path, {
    credentials: "include",
    ...rest,
    headers: {
      ...(body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: isForm ? body : JSON.stringify(body) } : {}),
  });
  if (response.status === 401 && !path.startsWith("/api/auth/login")) {
    onUnauthorized?.();
  }
  const text = await response.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiRequestError(
      response.status,
      error?.code ?? "REQUEST_FAILED",
      error?.message ?? `请求失败（${response.status}）`,
    );
  }
  return data as T;
};

const qs = (params: Record<string, string | number | undefined | null>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const value = search.toString();
  return value ? `?${value}` : "";
};

export const api = {
  bootstrap: () => request<Bootstrap>("/api/bootstrap"),
  login: (passcode: string) =>
    request<{ user: { id: string }; needs_onboarding: boolean }>("/api/auth/login", {
      method: "POST",
      body: { passcode },
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  updateCompanion: (update: CompanionUpdate) =>
    request<Companion>("/api/companion", { method: "PUT", body: update }),

  listAtoms: (params: {
    q?: string;
    from?: string;
    to?: string;
    cursor?: string;
    limit?: number;
  }) => request<CorridorListResponse>(`/api/corridor/atoms${qs(params)}`),
  createAtom: (input: CreateAtomRequest) =>
    request<CorridorAtom>("/api/corridor/atoms", { method: "POST", body: input }),
  updateAtom: (id: string, input: UpdateAtomRequest) =>
    request<CorridorAtom>(`/api/corridor/atoms/${id}`, { method: "PATCH", body: input }),
  deleteAtom: (id: string) =>
    request<{ ok: boolean }>(`/api/corridor/atoms/${id}`, { method: "DELETE" }),
  thread: (rootId: string) => request<CorridorThread>(`/api/corridor/atoms/${rootId}/replies`),
  reply: (rootId: string, input: CreateAtomRequest) =>
    request<CorridorAtom>(`/api/corridor/atoms/${rootId}/replies`, {
      method: "POST",
      body: input,
    }),

  chatHistory: (params: { cursor?: string; limit?: number } = {}) =>
    request<ChatHistoryResponse>(`/api/chat/history${qs(params)}`),
  sendChat: (input: ChatSendRequest) =>
    request<AcceptedResponse>("/api/chat/send", { method: "POST", body: input }),
  resolveApproval: (approvalId: string, input: ApprovalResolveRequest) =>
    request<AcceptedResponse & { workflow_id: string | null }>(
      `/api/approvals/${approvalId}/resolve`,
      { method: "POST", body: input },
    ),

  listTasks: (filter: { status?: TaskStatus; source?: TaskSource } = {}) =>
    request<{ tasks: Task[] }>(`/api/tasks${qs({ status: filter.status, source: filter.source })}`),
  createTask: (input: CreateTaskRequest) =>
    request<Task>("/api/tasks", { method: "POST", body: input }),
  taskDetail: (id: string) => request<TaskDetail>(`/api/tasks/${id}`),
  replyTask: (id: string, input: TaskReplyRequest) =>
    request<AcceptedResponse>(`/api/tasks/${id}/reply`, { method: "POST", body: input }),
  cancelTask: (id: string) =>
    request<{ ok: boolean; status: string }>(`/api/tasks/${id}/cancel`, { method: "POST" }),

  listRoutines: () => request<{ routines: Routine[] }>("/api/routines"),
  routineDetail: (id: string) => request<RoutineDetail>(`/api/routines/${id}`),
  createRoutine: (input: RoutineCreateRequest) =>
    request<{ routine: Routine }>("/api/routines", { method: "POST", body: input }),
  updateRoutine: (id: string, input: RoutineUpdateRequest) =>
    request<{ routine: Routine }>(`/api/routines/${id}`, { method: "PATCH", body: input }),
  deleteRoutine: (id: string) =>
    request<{ ok: boolean }>(`/api/routines/${id}`, { method: "DELETE" }),

  startRoutineSetup: (text: string) =>
    request<{ session: RoutineSetupSession }>("/api/routine-setup", {
      method: "POST",
      body: { request: text },
    }),
  routineSetup: (id: string) =>
    request<{
      session: RoutineSetupSession;
      messages: OutboxMessage[];
      user_messages: Array<{ id: string; content: string; created_at: string }>;
    }>(`/api/routine-setup/${id}`),
  replyRoutineSetup: (id: string, text: string) =>
    request<AcceptedResponse>(`/api/routine-setup/${id}/reply`, {
      method: "POST",
      body: { text, client_event_id: crypto.randomUUID() },
    }),

  profileSettings: () => request<ProfileSettingsResponse>("/api/profile"),
  updateProfileSettings: (input: ProfileSettings) =>
    request<ProfileSettingsResponse>("/api/profile", { method: "PUT", body: input }),

  memoryTree: () => request<MemoryTree>("/api/memories"),
  memoryFile: (path: string) => request<MemoryFile>(`/api/memories/file${qs({ path })}`),
  saveMemory: (path: string, contentMd: string, expectedVersion: number) =>
    request<{ file: MemoryFile }>("/api/memories/file", {
      method: "PUT",
      body: { path, content_md: contentMd, expected_version: expectedVersion },
    }),
  deleteMemory: (path: string) =>
    request<{ ok: boolean }>(`/api/memories/file${qs({ path })}`, { method: "DELETE" }),

  inspector: (limit = 20) => request<InspectorOverview>(`/api/inspector/overview${qs({ limit })}`),
  triggerDreaming: () =>
    request<{ accepted: boolean; workflow_id: string | null }>("/api/inspector/dreaming/trigger", {
      method: "POST",
    }),

  briefings: () => request<BriefingListResponse>("/api/briefings"),
  updateBriefingPreference: (preference: string) =>
    request<{ preference: string }>("/api/briefings/preference", {
      method: "PUT",
      body: { preference },
    }),
  generateBriefing: (date?: string) =>
    request<{ briefing: DailyBriefing }>("/api/briefings/generate", {
      method: "POST",
      body: date ? { date } : {},
    }),

  diaries: () => request<DiaryListResponse>("/api/diaries"),
  diary: (date: string) => request<CompanionDiary>(`/api/diaries/${encodeURIComponent(date)}`),
  generateDiary: (date?: string) =>
    request<{ diary: CompanionDiary }>("/api/diaries/generate", {
      method: "POST",
      body: date ? { date } : {},
    }),
  updateDiary: (date: string, input: DiaryUpdateRequest) =>
    request<CompanionDiary>(`/api/diaries/${encodeURIComponent(date)}`, {
      method: "PUT",
      body: input,
    }),

  uploadImage: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<{ r2_key: string; url: string }>("/api/media/upload", {
      method: "POST",
      body: form,
    });
  },
};
