import type {
  AcceptedResponse,
  ApprovalResolveRequest,
  AuthConfig,
  Bootstrap,
  BriefingListResponse,
  ChatHistoryResponse,
  ChatSendRequest,
  Companion,
  CompanionDiary,
  CompanionUpdate,
  ConnectionTestResponse,
  ConnectorTest,
  ConnectorsConfig,
  ConnectorsConfigUpdate,
  CorridorAtom,
  CorridorListResponse,
  CorridorThread,
  CreateAtomRequest,
  CreateTaskRequest,
  DailyBriefing,
  DiaryListResponse,
  DiaryUpdateRequest,
  InspectorOverview,
  InviteMemberRequest,
  InviteResponse,
  LoginResponse,
  Member,
  MemberPreferences,
  MembersResponse,
  MemoryFile,
  MemoryImportOptions,
  MemoryImportResponse,
  MemoryTree,
  MemoryFolderCreateRequest,
  OnboardingCompleteRequest,
  SuccessResponse,
  ModelConfig,
  ModelConfigUpdate,
  ModelProbeResponse,
  ModelTestResponse,
  NotificationPreferences,
  OutboxMessage,
  ProfileSettings,
  ProfileSettingsResponse,
  PushConfig,
  PushSubscribeRequest,
  Routine,
  RoutineCreateRequest,
  RoutineDetail,
  RoutineSetupSession,
  RoutineUpdateRequest,
  SettingsUsage,
  Task,
  TaskDetail,
  TaskReplyRequest,
  TaskSource,
  TaskStatus,
  UpdateAtomRequest,
  UpdateMemberRequest,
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
  careMemberId?: string | null;
}

const MEMBER_HUB_PATH_PATTERN =
  /^\/api\/(?:bootstrap|onboarding|companion|corridor|chat|approvals|tasks|routines|routine-setup|profile|memories|inspector|briefings|diaries|media|push)(?:\/|\?|$)/;

const pathWithoutQuery = (path: string): string => path.split("?")[0] ?? path;

export const isMemberHubPath = (path: string): boolean =>
  pathWithoutQuery(path) === "/api/settings/usage" || MEMBER_HUB_PATH_PATTERN.test(path);

const isPublicAuthPath = (path: string): boolean => {
  const pathname = pathWithoutQuery(path);
  return (
    pathname === "/api/auth/config" ||
    pathname === "/api/auth/login" ||
    pathname === "/api/auth/email/start" ||
    pathname === "/api/auth/email/verify"
  );
};

let activeCareMemberId: string | null = null;
export const getCareMemberId = (): string | null => activeCareMemberId;
export const setCareMemberId = (memberId: string | null): void => {
  activeCareMemberId = memberId;
};

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (handler: (() => void) | null): void => {
  onUnauthorized = handler;
};

let onCareDenied: ((memberId: string) => void) | null = null;
export const setCareDeniedHandler = (handler: ((memberId: string) => void) | null): void => {
  onCareDenied = handler;
};

export const mediaUrl = (
  url: string | null | undefined,
  careMemberId: string | null = activeCareMemberId,
): string | undefined => {
  if (!url) return undefined;
  if (!careMemberId || !url.startsWith("/api/media/")) return url;
  const parsed = new URL(url, "http://shiguang.local");
  parsed.searchParams.set("as_member", careMemberId);
  return `${parsed.pathname}${parsed.search}`;
};

const request = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const { body, headers, careMemberId, ...rest } = options;
  const isForm = body instanceof FormData;
  const effectiveCareId = careMemberId !== undefined ? careMemberId : activeCareMemberId;
  const careHeaderId = effectiveCareId && isMemberHubPath(path) ? effectiveCareId : null;

  const response = await fetch(path, {
    credentials: "include",
    ...rest,
    headers: {
      ...(body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      ...(careHeaderId ? { "X-Care-Member": careHeaderId } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: isForm ? body : JSON.stringify(body) } : {}),
  });
  if (response.status === 401 && !isPublicAuthPath(path)) {
    onUnauthorized?.();
  }
  const text = await response.text();
  let data: unknown = null;
  let invalidJson = false;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      invalidJson = true;
    }
  }
  if (!response.ok) {
    const error =
      data && typeof data === "object"
        ? (data as { error?: { code?: string; message?: string } }).error
        : undefined;
    if (response.status === 403 && careHeaderId && error?.code !== "CARE_READ_ONLY") {
      onCareDenied?.(careHeaderId);
    }
    throw new ApiRequestError(
      response.status,
      error?.code ?? "REQUEST_FAILED",
      error?.message ?? `请求失败（${response.status}）`,
    );
  }
  if (invalidJson) {
    throw new ApiRequestError(response.status, "INVALID_RESPONSE", "服务返回了无效响应");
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
  pushConfig: () => request<PushConfig>("/api/push/config"),
  updateNotificationPreferences: (body: NotificationPreferences) =>
    request<{ preferences: NotificationPreferences }>("/api/push/preferences", {
      method: "PUT",
      body,
    }),
  subscribePush: (body: PushSubscribeRequest) =>
    request<{ subscription_count: number }>("/api/push/subscribe", { method: "POST", body }),
  unsubscribePush: (endpoint: string) =>
    request<{ subscription_count: number }>("/api/push/subscribe", {
      method: "DELETE",
      body: { endpoint },
    }),
  probeModel: () => request<ModelProbeResponse>("/api/model/probe", { method: "POST" }),
  modelConfig: () => request<ModelConfig>("/api/settings/model"),
  updateModelConfig: (body: ModelConfigUpdate) =>
    request<ModelConfig>("/api/settings/model", { method: "PUT", body }),
  testModel: (body: ModelConfigUpdate = {}) =>
    request<ModelTestResponse>("/api/settings/model/test", { method: "POST", body }),
  connectorsConfig: () => request<ConnectorsConfig>("/api/settings/connectors"),
  updateConnectorsConfig: (body: ConnectorsConfigUpdate) =>
    request<ConnectorsConfig>("/api/settings/connectors", { method: "PUT", body }),
  testConnector: (body: ConnectorTest) =>
    request<ConnectionTestResponse>("/api/settings/connectors/test", { method: "POST", body }),
  settingsUsage: () => request<SettingsUsage>("/api/settings/usage"),
  authConfig: () => request<AuthConfig>("/api/auth/config"),
  login: (passcode: string) =>
    request<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: { passcode },
    }),
  startEmailOtp: (email: string) =>
    request<{ ok: boolean }>("/api/auth/email/start", {
      method: "POST",
      body: { email },
    }),
  verifyEmailOtp: (email: string, code: string) =>
    request<LoginResponse>("/api/auth/email/verify", {
      method: "POST",
      body: { email, code },
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  bootstrap: (careMemberId?: string | null) =>
    request<Bootstrap>("/api/bootstrap", careMemberId !== undefined ? { careMemberId } : {}),

  listMembers: () => request<MembersResponse>("/api/household/members"),
  inviteMember: (input: InviteMemberRequest) =>
    request<InviteResponse>("/api/household/invite", { method: "POST", body: input }),
  updateMember: (id: string, input: UpdateMemberRequest) =>
    request<Member>(`/api/household/members/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: input,
    }),
  revokeMember: (id: string) =>
    request<{ ok: boolean }>(`/api/household/members/${encodeURIComponent(id)}/revoke`, {
      method: "POST",
    }),
  updateMyPreferences: (input: MemberPreferences) =>
    request<Member>("/api/me/preferences", { method: "PATCH", body: input }),

  completeOnboarding: (input: OnboardingCompleteRequest) =>
    request<SuccessResponse>("/api/onboarding/complete", { method: "POST", body: input }),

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

  createMemoryFolder: (input: MemoryFolderCreateRequest) =>
    request<SuccessResponse>("/api/memories/folders", { method: "POST", body: input }),
  deleteMemoryFolder: (name: string) =>
    request<SuccessResponse>(`/api/memories/folders/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  memoryTree: () => request<MemoryTree>("/api/memories"),
  importMemory: (file: File, options: MemoryImportOptions) => {
    const body = new FormData();
    body.set("file", file);
    if (options.folder) body.set("folder", options.folder);
    body.set("organize", String(options.organize));
    return request<MemoryImportResponse>("/api/memories/import", { method: "POST", body });
  },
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
