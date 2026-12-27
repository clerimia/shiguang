import type {
  AcceptedResponse,
  ApprovalResolveRequest,
  ApprovalSummary,
  ArtifactDetail,
  ArtifactListQuery,
  ArtifactListResponse,
  ArtifactRevision,
  ArtifactShareState,
  ArtifactSummary,
  AuthConfig,
  AvatarUploadResponse,
  Bootstrap,
  BotUpdate,
  BriefingListResponse,
  BriefingPeriod,
  CapabilitiesConfig,
  CapabilityTestRequest,
  ChatHistoryResponse,
  ChatSearchResponse,
  ChatSendRequest,
  CompanionDiary,
  ConnectionTestResponse,
  CreateArtifactShareRequest,
  CreateArtifactShareResponse,
  CreateMomentRequest,
  CreateTagRequest,
  CreateThreadRequest,
  CreateTaskRequest,
  DailyBriefing,
  DiaryListResponse,
  DiaryUpdateRequest,
  FeishuConfig,
  FeishuConfigUpdate,
  GeneralSettings,
  LoginResponse,
  MachineBrowserInput,
  MachineBrowserResult,
  MachineInstallation,
  MachineInstallationCreate,
  MachineInstallationStatus,
  MachineMaintenance,
  MachineView,
  MachineNode,
  MachineNodeUpdateRequest,
  MachinePairing,
  MachinePatch,
  MachineTokenRotateResponse,
  McpServer,
  McpServerCreateRequest,
  McpServerUpdateRequest,
  MemoryDeleteQuery,
  MemoryFile,
  MemoryFolderCreateRequest,
  MemoryImportOptions,
  MemoryImportResponse,
  MemorySearchResponse,
  MemoryTree,
  ModelConfig,
  ModelConfigUpdate,
  ModelUnavailableReason,
  ModelDiscoverRequest,
  ModelDiscoverResponse,
  ModelProbeResponse,
  ModelTestResponse,
  NotificationPreferences,
  OnboardingCompleteRequest,
  OwnerPreferencesUpdate,
  ProfileSettings,
  ProfileSettingsResponse,
  PublishArtifactInput,
  PushConfig,
  PushSubscribeRequest,
  SearchCapability,
  SearchCapabilityUpdate,
  SettingsOverview,
  SettingsUsage,
  SkillItem,
  SkillUpdateRequest,
  MomentCaptureRotateResponse,
  MomentCaptureSettings,
  Moment,
  MomentListQuery,
  MomentListResponse,
  MomentMediaUploadResponse,
  Tag,
  ThreadDetail,
  ThreadSummary,
  SuccessResponse,
  Task,
  TaskDetail,
  TaskListQuery,
  TaskReplyRequest,
  UpdateArtifactShareRequest,
  UpdateMomentRequest,
  UpdateTagRequest,
  UpdateThreadRequest,
  UpdateTaskRequest,
} from "@shiguang/shared";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly reason?: ModelUnavailableReason,
    readonly retry_after?: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

interface RequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
}

const pathWithoutQuery = (path: string): string => path.split("?")[0] ?? path;

const isPublicAuthPath = (path: string): boolean => {
  const pathname = pathWithoutQuery(path);
  return pathname === "/api/auth/config" || pathname === "/api/auth/login";
};

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (handler: (() => void) | null): void => {
  onUnauthorized = handler;
};

export const mediaUrl = (url: string | null | undefined): string | undefined => url || undefined;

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
        ? (
            data as {
              error?: {
                code?: string;
                message?: string;
                reason?: ModelUnavailableReason;
                retry_after?: number;
              };
            }
          ).error
        : undefined;
    throw new ApiRequestError(
      response.status,
      error?.code ?? "REQUEST_FAILED",
      error?.message ?? `请求失败（${response.status}）`,
      error?.reason,
      error?.retry_after,
    );
  }
  if (invalidJson) {
    throw new ApiRequestError(response.status, "INVALID_RESPONSE", "服务返回了无效响应");
  }
  return data as T;
};

const qs = (params: Record<string, string | number | boolean | undefined | null>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const value = search.toString();
  return value ? `?${value}` : "";
};

export interface GeneralSettingsUpdate
  extends Omit<BotUpdate, "name">, Omit<OwnerPreferencesUpdate, "display_name"> {
  owner_display_name?: OwnerPreferencesUpdate["display_name"];
  bot_name?: BotUpdate["name"];
  notifications?: NotificationPreferences;
}

export const api = {
  /* Auth & Bootstrap */
  authConfig: () => request<AuthConfig>("/api/auth/config"),
  login: (passcode: string) =>
    request<LoginResponse>("/api/auth/login", { method: "POST", body: { passcode } }),
  logout: () => request<SuccessResponse>("/api/auth/logout", { method: "POST" }),
  bootstrap: () => request<Bootstrap>("/api/bootstrap"),
  completeOnboarding: (input: OnboardingCompleteRequest) =>
    request<Bootstrap>("/api/onboarding/complete", { method: "POST", body: input }),
  uploadAvatar: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<AvatarUploadResponse>("/api/settings/avatar", { method: "POST", body: form });
  },

  /* Push & Notifications */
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

  /* Moment Stream (拾光) */
  listMoments: (params: MomentListQuery) =>
    request<MomentListResponse>(`/api/moments${qs(params)}`),
  createMoment: (input: CreateMomentRequest) =>
    request<Moment>("/api/moments", { method: "POST", body: input }),
  getMoment: (id: string) => request<Moment>(`/api/moments/${encodeURIComponent(id)}`),
  updateMoment: (id: string, input: UpdateMomentRequest) =>
    request<Moment>(`/api/moments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteMoment: (id: string) =>
    request<SuccessResponse>(`/api/moments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listThreads: () => request<{ items: ThreadSummary[] }>("/api/moments/threads"),
  createThread: (input: CreateThreadRequest) =>
    request<ThreadSummary>("/api/moments/threads", { method: "POST", body: input }),
  threadDetail: (threadId: string) =>
    request<ThreadDetail>(`/api/moments/threads/${encodeURIComponent(threadId)}`),
  updateThread: (threadId: string, input: UpdateThreadRequest) =>
    request<ThreadSummary>(`/api/moments/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteThread: (threadId: string) =>
    request<SuccessResponse>(`/api/moments/threads/${encodeURIComponent(threadId)}`, {
      method: "DELETE",
    }),
  listTags: () => request<{ items: Tag[] }>("/api/moments/tags"),
  createTag: (input: CreateTagRequest) =>
    request<Tag>("/api/moments/tags", { method: "POST", body: input }),
  updateTag: (tagId: string, input: UpdateTagRequest) =>
    request<Tag>(`/api/moments/tags/${encodeURIComponent(tagId)}`, {
      method: "PATCH",
      body: input,
    }),
  deleteTag: (tagId: string) =>
    request<SuccessResponse>(`/api/moments/tags/${encodeURIComponent(tagId)}`, {
      method: "DELETE",
    }),
  uploadMomentMedia: (file: File, options?: { duration_ms?: number }) => {
    const form = new FormData();
    form.append("file", file);
    if (options?.duration_ms !== undefined && options.duration_ms >= 0) {
      form.append("duration_ms", String(Math.round(options.duration_ms)));
    }
    return request<MomentMediaUploadResponse>("/api/moments/media", {
      method: "POST",
      body: form,
    });
  },
  momentCaptureSettings: () =>
    request<MomentCaptureSettings>("/api/settings/moment-capture", { cache: "no-store" }),
  rotateMomentCaptureToken: () =>
    request<MomentCaptureRotateResponse>("/api/settings/moment-capture/rotate", {
      method: "POST",
      cache: "no-store",
    }),
  disableMomentCapture: () =>
    request<MomentCaptureSettings>("/api/settings/moment-capture", {
      method: "DELETE",
      cache: "no-store",
    }),

  /* Chat */
  chatHistory: (params: { cursor?: string; limit?: number } = {}) =>
    request<ChatHistoryResponse>(`/api/chat/history${qs(params)}`),
  sendChat: (input: ChatSendRequest) =>
    request<AcceptedResponse>("/api/chat/send", { method: "POST", body: input }),
  searchChat: (q: string, limit?: number) =>
    request<ChatSearchResponse>(`/api/chat/search${qs({ q, limit })}`),

  /* Approvals */
  listApprovals: () => request<{ items: ApprovalSummary[] }>("/api/approvals"),
  resolveApproval: (approvalId: string, input: ApprovalResolveRequest) =>
    request<AcceptedResponse>(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: input,
    }),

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

  /* Artifacts */
  listArtifacts: (params: ArtifactListQuery = {}) =>
    request<ArtifactListResponse>(
      `/api/artifacts${qs({
        type: params.type,
        category: params.category,
        task_id: params.task_id,
        q: params.q,
        cursor: params.cursor,
        limit: params.limit,
      })}`,
    ),
  publishArtifact: (input: PublishArtifactInput) =>
    request<{ artifact: ArtifactSummary; revision: ArtifactRevision; isNew: boolean }>(
      "/api/artifacts",
      { method: "POST", body: input },
    ),
  artifactDetail: (id: string) =>
    request<ArtifactDetail>(`/api/artifacts/${encodeURIComponent(id)}`),
  artifactVersion: async (id: string, version: number): Promise<ArtifactRevision> => {
    const res = await request<{ artifact: ArtifactSummary; revision: ArtifactRevision }>(
      `/api/artifacts/${encodeURIComponent(id)}/versions/${version}`,
    );
    return res.revision;
  },
  artifactDownloadUrl: (id: string, version: number) =>
    `/api/artifacts/${encodeURIComponent(id)}/versions/${version}/download`,
  deleteArtifact: (id: string) =>
    request<SuccessResponse>(`/api/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getArtifactShare: (id: string) =>
    request<ArtifactShareState>(`/api/artifacts/${encodeURIComponent(id)}/share`, {
      cache: "no-store",
    }),
  createArtifactShare: (id: string, body: CreateArtifactShareRequest) =>
    request<CreateArtifactShareResponse>(`/api/artifacts/${encodeURIComponent(id)}/share`, {
      method: "POST",
      cache: "no-store",
      body,
    }),
  updateArtifactShare: (id: string, body: UpdateArtifactShareRequest) =>
    request<ArtifactShareState>(`/api/artifacts/${encodeURIComponent(id)}/share`, {
      method: "PUT",
      cache: "no-store",
      body,
    }),
  deleteArtifactShare: (id: string, bindingId: string) =>
    request<ArtifactShareState>(`/api/artifacts/${encodeURIComponent(id)}/share`, {
      method: "DELETE",
      cache: "no-store",
      headers: { "If-Match": bindingId },
    }),

  /* Memory */
  memoryTree: () => request<MemoryTree>("/api/memories"),
  createMemoryFolder: (input: MemoryFolderCreateRequest) =>
    request<SuccessResponse>("/api/memories/folders", { method: "POST", body: input }),
  deleteMemoryFolder: (name: string) =>
    request<SuccessResponse>(`/api/memories/folders/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  searchMemories: (q: string, folder?: string, limit?: number) =>
    request<MemorySearchResponse>(`/api/memories/search${qs({ q, folder, limit })}`),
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
  deleteMemory: (query: MemoryDeleteQuery) =>
    request<SuccessResponse>(`/api/memories/file${qs(query)}`, { method: "DELETE" }),

  /* Briefings & Diaries */
  briefings: () => request<BriefingListResponse>("/api/briefings"),
  updateBriefingPreference: (preference: string, period: BriefingPeriod = "morning") =>
    request<{ preference: string; period: BriefingPeriod }>("/api/briefings/preference", {
      method: "PUT",
      body: { preference, period },
    }),
  generateBriefing: (date?: string, period: BriefingPeriod = "morning") =>
    request<{ briefing: DailyBriefing }>("/api/briefings/generate", {
      method: "POST",
      body: { ...(date ? { date } : {}), period },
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

  /* Settings (5 groups) */
  settingsOverview: () => request<SettingsOverview>("/api/settings/overview"),
  updateGeneralSettings: (body: GeneralSettingsUpdate) =>
    request<GeneralSettings>("/api/settings/general", { method: "PUT", body }),

  modelConfig: () => request<ModelConfig>("/api/settings/model"),
  updateModelConfig: (body: ModelConfigUpdate) =>
    request<ModelConfig>("/api/settings/model", { method: "PUT", body }),
  discoverModels: (body: ModelDiscoverRequest = {}) =>
    request<ModelDiscoverResponse>("/api/settings/model/discover", { method: "POST", body }),
  testModel: (body: ModelConfigUpdate = {}) =>
    request<ModelTestResponse>("/api/settings/model/test", { method: "POST", body }),
  probeModel: () => request<ModelProbeResponse>("/api/settings/model/probe", { method: "POST" }),
  settingsUsage: () => request<SettingsUsage>("/api/settings/usage"),
  profileSettings: () => request<ProfileSettingsResponse>("/api/profile"),
  updateProfileSettings: (input: ProfileSettings) =>
    request<ProfileSettingsResponse>("/api/profile", { method: "PUT", body: input }),

  capabilitiesOverview: async (): Promise<CapabilitiesConfig> => {
    const overview = await request<SettingsOverview>("/api/settings/overview");
    return overview.capabilities;
  },
  updateSearchCapability: (body: SearchCapabilityUpdate) =>
    request<SearchCapability>("/api/settings/capabilities/search", { method: "PUT", body }),
  updateFeishuCapability: (body: FeishuConfigUpdate) =>
    request<FeishuConfig>("/api/settings/capabilities/feishu", { method: "PUT", body }),

  listMcpServers: () => request<{ items: McpServer[] }>("/api/settings/capabilities/mcp"),
  createMcpServer: (body: McpServerCreateRequest) =>
    request<McpServer>("/api/settings/capabilities/mcp", { method: "POST", body }),
  updateMcpServer: (id: string, body: McpServerUpdateRequest) =>
    request<McpServer>(`/api/settings/capabilities/mcp/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
    }),
  deleteMcpServer: (id: string) =>
    request<SuccessResponse>(`/api/settings/capabilities/mcp/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listSkills: () => request<{ items: SkillItem[] }>("/api/settings/capabilities/skills"),
  updateSkill: (id: string, body: SkillUpdateRequest) =>
    request<SkillItem>(`/api/settings/capabilities/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
    }),

  machineStatus: () =>
    request<{ machine: MachineNode | null }>("/api/settings/capabilities/machine"),
  updateMachine: (body: MachineNodeUpdateRequest) =>
    request<{ machine: MachineNode }>("/api/settings/capabilities/machine", {
      method: "PATCH",
      body,
    }),
  listMachines: () =>
    request<{ items: MachineNode[] }>("/api/settings/capabilities/machines", { cache: "no-store" }),
  createMachineInstallation: (body: MachineInstallationCreate) =>
    request<MachineInstallation>("/api/settings/capabilities/machines/installations", {
      method: "POST",
      cache: "no-store",
      body,
    }),
  machineInstallationStatus: (id: string, signal?: AbortSignal) =>
    request<MachineInstallationStatus>(
      `/api/settings/capabilities/machines/installations/${encodeURIComponent(id)}`,
      { cache: "no-store", signal },
    ),
  reissueMachinePairing: (id: string) =>
    request<MachinePairing>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/pairing`,
      {
        method: "POST",
        cache: "no-store",
      },
    ),
  patchMachine: (id: string, body: MachinePatch) =>
    request<MachineNode>(`/api/settings/capabilities/machines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      cache: "no-store",
      body,
    }),
  rotateMachineToken: (id?: string) =>
    request<MachineTokenRotateResponse>(
      id === undefined
        ? "/api/settings/capabilities/machine/rotate-token"
        : `/api/settings/capabilities/machines/${encodeURIComponent(id)}/rotate-token`,
      { method: "POST", cache: "no-store" },
    ),
  deleteMachine: (id: string) =>
    request<SuccessResponse>(`/api/settings/capabilities/machines/${encodeURIComponent(id)}`, {
      method: "DELETE",
      cache: "no-store",
    }),
  machineBrowser: (id: string, body: MachineBrowserInput) =>
    request<MachineBrowserResult>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/browser`,
      {
        method: "POST",
        cache: "no-store",
        body,
      },
    ),

  machineMaintenance: (id: string, body: MachineMaintenance) =>
    request<{ accepted: true }>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/maintenance`,
      { method: "POST", cache: "no-store", body },
    ),
  machineRelease: (id: string) =>
    request<{ released: true }>(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/release`,
      { method: "POST", cache: "no-store", body: {} },
    ),
  machineView: (id: string, view: MachineView) => {
    const url = new URL(
      `/api/settings/capabilities/machines/${encodeURIComponent(id)}/view${qs(view)}`,
      window.location.origin,
    );
    url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url.href);
    socket.binaryType = "arraybuffer";
    return socket;
  },

  testCapability: (body: CapabilityTestRequest, signal?: AbortSignal) =>
    request<ConnectionTestResponse>("/api/settings/capabilities/test", {
      method: "POST",
      cache: "no-store",
      body,
      signal,
    }),

  soul: () => request<MemoryFile>("/api/settings/soul"),
  saveSoul: (contentMd: string, expectedVersion: number) =>
    request<{ file: MemoryFile }>("/api/settings/soul", {
      method: "PUT",
      body: { content_md: contentMd, expected_version: expectedVersion },
    }),
};
