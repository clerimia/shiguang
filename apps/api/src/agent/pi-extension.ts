import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionTask,
  defineDoc,
  defineEntry,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  section,
  ToolTask,
  type ConversationId,
  type Extension,
  type HookApi,
  type JsonObject,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  ArtifactDetail,
  ArtifactRef,
  ArtifactSummary,
  ArtifactType,
  Bot,
  Channel,
  CostTier,
  EditableField,
  MachineNode,
  MachineBrowserInput,
  MachineBrowserResult,
  MachineExecResult,
  MachineListResult,
  MachineReadResult,
  MachineWriteResult,
  MemoryFileSummary,
  MemoryWriteOutcome,
  MessageLineage,
  MessagePart,
  ModelTier,
  OutboxMessage,
  ProductionKind,
  RiskLevel,
  RunConclusion,
  RunOutcome,
  SessionKind,
  SkillItem,
  Moment,
  Task,
  TaskCallback,
  TaskDetail,
  TaskEffort,
  TaskRun,
  TaskRunStatus,
  TaskSource,
  TaskStatus,
  TaskTrigger,
  TaskUpdateStrategy,
  ToolSet,
  TriggerKind,
  TriggerType,
} from "@shiguang/shared";
import {
  artifactRefsSchema,
  artifactTypeSchema,
  newId,
  publishArtifactInputSchema,
} from "@shiguang/shared";
import type { ModelGuard } from "../durable/model-guard";
import type { ApprovalDecision, ApprovalRow } from "../durable/repos/approvals";
import type { DreamingProgress } from "../durable/repos/dreaming";
import type { MemoryDeleteOutcome } from "../durable/repos/memory";
import { isProtectedMemory, MEMORY_INDEX_PATH } from "../durable/repos/memory";
import { isValidCron, nextRunAt } from "../lib/cron";
import { safeMemoryPath, truncate } from "../lib/text";
import { browserActions, machineApproval, taskBrowser, taskMachine } from "./machine-target";
import { rejectPayload } from "./pi-providers";
import { COST_BUDGETS, MACHINE_TOOL_NAMES, MEMORY_IMPORT_TOOL_NAMES, TOOL_SETS } from "./profile";
import {
  buildContextPromptSection,
  buildCorePromptSection,
  type ActiveTaskSummary,
} from "./prompts";

/* ------------------------------------------------------------------ */
/* Entries, Docs & Generic ApprovalSignal                              */
/* ------------------------------------------------------------------ */

export interface ShiguangUserInputData {
  message_id: string;
  channel: Channel;
  display: string;
  turn_id: string;
  trigger_type: TriggerType;
  trigger_source: string;
  origin_message_id: string | null;
  source_moment_ids: string[];
  source_artifact_refs: ArtifactRef[];
  created_at: number;
  [key: string]: JsonValue;
}

export const UserInputEntry = defineEntry<ShiguangUserInputData>("shiguang.user_input");

export interface ShiguangTaskCallbackData extends TaskCallback {
  [key: string]: JsonValue;
}

export const TaskCallbackEntry = defineEntry<ShiguangTaskCallbackData>("shiguang.task_callback");
export const AnchorEntry = defineEntry<{ created_at: number }>("shiguang.anchor");

export interface ShiguangSessionMeta extends JsonObject {
  homeId: string | null;
  machineRole: MachineNode["role"] | null;
  sessionId: string;
  taskId: string;
  runId: string;
  kind: SessionKind;
  source: TaskSource;
  title: string;
  channel: string;
  sourceChannel: Channel;
  targetChannel: Channel;
  effort: TaskEffort;
  isScheduled: boolean;
  inTimeline: boolean;
  notifyToTimeline: boolean;
  turnId: string | null;
  triggerType: TriggerType;
  triggerSource: string;
  originMessageId: string | null;
  sourceMomentIds: string[];
  sourceArtifactRefs: ArtifactRef[];
  dreamingProgress: DreamingProgress | null;
  routineTaskId: string | null;
  importPath: string | null;
  importImageKey: string | null;
  profileModelTier: ModelTier;
  profileCostTier: CostTier;
  toolSet: ToolSet;
  timezone: string;
}

export const ShiguangSessionMetaDoc = defineDoc<ShiguangSessionMeta>({
  kind: "shiguang.session_meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    homeId: null, machineRole:null,
    sessionId: "main",
    taskId: "main",
    runId: "main",
    kind: "channel_root",
    source: "user_request",
    title: "主对话",
    channel: "chat:web",
    sourceChannel: "web",
    targetChannel: "web",
    effort: "medium",
    isScheduled: false,
    inTimeline: true,
    notifyToTimeline: true,
    turnId: null,
    triggerType: "user_message",
    triggerSource: "chat",
    originMessageId: null,
    sourceMomentIds: [],
    sourceArtifactRefs: [],
    dreamingProgress: null,
    routineTaskId: null,
    importPath: null,
    importImageKey: null,
    profileModelTier: "fast",
    profileCostTier: "standard",
    toolSet: "channel_root",
    timezone: "Asia/Shanghai",
  }),
  checkpointWhen: () => true,
});

export interface BufferedConclusion extends JsonObject {
  kind: ProductionKind;
  summary: string;
  user_facing_message: string | null;
}

export interface ShiguangRunBuffer extends JsonObject {
  runKey: string;
  startedAt: number;
  parts: JsonValue[];
  conclusion: BufferedConclusion | null;
  memoryVersions: Record<string, number>;
  modifiedMemoryPaths: string[];
  publishedArtifactRefs: ArtifactRef[];
}

export const ShiguangRunBufferDoc = defineDoc<ShiguangRunBuffer>({
  kind: "shiguang.run_buffer",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    runKey: "",
    startedAt: 0,
    parts: [],
    conclusion: null,
    memoryVersions: {},
    modifiedMemoryPaths: [],
    publishedArtifactRefs: [],
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 8,
});

/**
 * Generic HITL approval signal serving high-risk Machine operations
 * and restricted MCP tool calls.
 */
export const ApprovalSignal = defineSignal({
  name: "shiguang.approval",
  version: 2,
  schema: obj({
    approved: bool(),
    edited_params_json: opt(str()),
    note: opt(str()),
  }),
});

/**
 * Browser human takeover signal. Delivered exactly once on explicit
 * view release (after stopping human input and releasing the device lock).
 */
export const BrowserHandoffSignal = defineSignal({
  name: "shiguang.browser_handoff",
  version: 1,
  schema: obj({
    released: bool(),
    reason: opt(str()),
  }),
});

/* ------------------------------------------------------------------ */
/* Host Adapter Contract (zero Cloudflare dependency)                  */
/* ------------------------------------------------------------------ */

type MachineBinding=Pick<MachineNode,"id"|"role">;
export interface ShiguangHost {
  readImportImage(key: string): Promise<{ type: string; data: string }>;
  guard: Pick<ModelGuard, "check" | "observe" | "text">;
  now?: () => number;
  readRunInputs?: (
    conversationId: ConversationId,
    firstEntryId: number | undefined,
    lastEntryId: number | undefined,
  ) => Promise<ShiguangUserInputData[]>;
  getBot(): Promise<Bot>;
  getSystemMemory(
    sessionId: string,
  ): Promise<{ instructions: string; memoryIndex: string;profile?:string;profileVersion?:number; userDisplayName?: string | null }>;
  getActiveTasks(callerChannel?: Channel): Promise<ActiveTaskSummary[]>;
  getUnacknowledgedCompletedTasks(channel: Channel, limit?: number): Promise<ActiveTaskSummary[]>;
  getCapabilitiesSummary(): Promise<{
    enabledSkills: SkillItem[];
    mcpServerNames: string[];
    machineOnline: boolean;
  }>;

  searchMoments(query: string, limit: number): Promise<Moment[]>;
  listMemoryFiles(): Promise<MemoryFileSummary[]>;
  readMemoryFile(
    path: string,
    sessionId: string,
  ): Promise<{ path: string; title: string; content_md: string; version: number } | null>;
  peekMemoryFile(
    path: string,
  ): Promise<{ path: string; title: string; content_md: string; version: number } | null>;
  writeMemoryFile(input: {
    path: string;
    contentMd: string;append?:{section:string;text:string};
    title?: string;
    expectedVersion?: number;
    actor: "agent" | "dreaming" | "import";
    sourceRunId: string;
    requireBaselineForExisting?: boolean;
  }): Promise<MemoryWriteOutcome>;
  deleteMemoryFile(input: {
    path: string;
    expectedVersion: number;
    actor: "agent" | "dreaming";
    sourceRunId: string;
  }): Promise<MemoryDeleteOutcome>;

  /* Artifacts */
  publishArtifact(input: {
    artifactId?: string;
    baseVersion?: number;
    expectedCurrentVersion?: number;
    title: string;
    type: ArtifactType;
    mimeType?: string;
    language?: string | null;
    summary?: string;
    contentText?: string;
    sourceMachineId?: string;
    sourceMachinePath?: string;
    changeNote?: string;
    authorizedMachineId?: string | null;
    taskId?: string | null;
    runId?: string | null;
  }): Promise<{ artifact: ArtifactSummary; isNew: boolean }>;
  listArtifacts(filter: {
    type?: ArtifactType;
    taskId?: string;
    q?: string;
    limit?: number;
  }): Promise<ArtifactSummary[]>;
  readArtifact(id: string, version: number): Promise<ArtifactDetail | null>;

  /* VPS Machine */
  machineNodes(): Promise<MachineNode[]>;
  machineBrowser(nodeId: string, input: MachineBrowserInput,binding:MachineBinding): Promise<MachineBrowserResult>;
  machineList(input: {
    nodeId: string;binding:MachineBinding;
    path?: string;
    recursive?: boolean;
    maxEntries?: number;
  }): Promise<MachineListResult>;
  machineRead(input: {
    nodeId: string;binding:MachineBinding;
    path: string;
    offset?: number;
    maxBytes?: number;
    encoding?: "utf8" | "base64";
  }): Promise<MachineReadResult>;
  machineWrite(input: {
    nodeId: string;binding:MachineBinding;
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    createDirs?: boolean;
    append?: boolean;
  }): Promise<MachineWriteResult>;
  machineExec(input: {
    nodeId: string;binding:MachineBinding;
    command: string;
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
  }): Promise<MachineExecResult>;

  /* MCP */
  listMcpServersInfo(): Promise<
    Array<{ id: string; name: string; enabled: boolean; requireApproval: boolean }>
  >;
  listMcpToolsForServer(serverId: string): Promise<Array<{ name: string; description?: string }>>;
  callMcpTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;

  /* Tasks & Schedules (RFC-0004 5+5 Toolset) */
  startTask(input: {
    title: string;
    prompt: string;
    effort?: TaskEffort;
    originChannel: Channel;
    targetChannel?: Channel;
    expectedOutputs?: string[];
    priorArtifactRefs?: ArtifactRef[];
    authorizedMachineId?: string | null;
    turnId: string | null;
    originMessageId: string | null;
  }): Promise<{ task: Task; runId: string; status: TaskRunStatus }>;
  getTaskDetail(
    taskId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<TaskDetail | null>;
  updateTask(
    taskId: string,
    input: {
      message: string;
      strategy?: TaskUpdateStrategy;
      callerChannel: Channel;
      priorArtifactRefs?: ArtifactRef[];
    },
  ): Promise<{
    ok: boolean;
    status: TaskStatus | null;
    runId: string | null;
    mode: "updated_queued" | "steered" | "enqueued" | "reopened" | "not_found" | "blocked";
    note: string;
  }>;
  cancelTask(
    taskId: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: TaskStatus | null; cancelledRuns: number; note: string }>;
  listTasks(filter: {
    query?: string;
    status?: TaskStatus;
    kind?: Task["kind"];
    source?: TaskSource;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      title: string;
      kind: Task["kind"];
      status: TaskStatus;
      source: TaskSource;
      effort: TaskEffort;
      origin_channel: Channel;
      target_channel: Channel;
      is_system: boolean;
      summary: string;
    }>
  >;

  listSchedules(filter: { enabled?: boolean; kind?: TriggerKind; limit?: number }): Promise<
    Array<{
      id: string;
      task_id: string;
      title: string;
      trigger_kind: TriggerKind;
      cron_expr: string | null;
      fire_at: number | null;
      timezone: string;
      target_channel: Channel;
      effort: TaskEffort;
      enabled: boolean;
      is_system: boolean;
      next_fire_at: number | null;
      last_fired_at: number | null;
    }>
  >;
  getScheduleDetail(
    scheduleId: string,
  ): Promise<{ trigger: TaskTrigger; task: Task; recent_runs: TaskRun[] } | null>;
  createSchedule(input: {
    title: string;
    prompt: string;
    triggerKind: TriggerKind;
    cronExpr?: string;
    fireAt?: number;
    timezone: string;
    targetChannel: Channel;
    effort?: TaskEffort;
  }): Promise<{ trigger: TaskTrigger; task: Task; nextRuns: string[] }>;
  updateSchedule(
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      triggerKind?: TriggerKind;
      cronExpr?: string | null;
      fireAt?: number | null;
      timezone?: string;
      enabled?: boolean;
      targetChannel?: Channel;
      effort?: TaskEffort;
    },
  ): Promise<{ trigger: TaskTrigger; task: Task } | null>;
  removeSchedule(scheduleId: string): Promise<{ ok: boolean; reason?: "not_found" | "is_system" }>;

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

  searchWeb(query: string): Promise<string>;
  fetchPage(url: string): Promise<string>;

  /* Generic Approvals */
  createApprovalIfAbsent(input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    runId?: string | null;
    toolTaskId: number;
    toolName: string;
    toolCallId: string;
    actionSummary: string;
    riskLevel: RiskLevel;
    params: Record<string, unknown>;
    editableFields?: EditableField[];
    authorizedMachineId?: string | null;
    expiresAt: number;
  }): Promise<boolean>;
  finalizeApproval(
    approvalId: string,
    status: ApprovalDecision,
    now: number,
    edited?: Record<string, string>,
  ): Promise<ApprovalRow | null>;
  recordApprovalExecution(approvalId: string, result: Record<string, unknown>): Promise<void>;

  /* Browser Handoff (optional for minimal unit test doubles) */
  createBrowserHandoffIfAbsent?(input: {
    id: string;
    nodeId: string;
    nodeName: string;
    spaceId: 1 | 2;
    sessionId: string;
    taskId: string | null;
    runId: string | null;
    toolTaskId: number | null;
    canView: boolean;
    canRelease: boolean;
    expiresAt: number;
  }): Promise<boolean>;
  finalizeBrowserHandoff?(
    id: string,
    status: "released" | "cancelled" | "expired",
    now: number,
  ): Promise<{ status: "waiting" | "released" | "cancelled" | "expired" } | null>;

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

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const previewRuns = (crons: string[], timezone: string): string[] => {
  const from = new Date();
  const runs: string[] = [];
  for (const expression of crons) {
    let cursor = from;
    for (let i = 0; i < 3; i += 1) {
      const next = nextRunAt(expression, cursor, timezone);
      if (!next) break;
      runs.push(new Date(next).toISOString());
      cursor = new Date(next + 1000);
    }
  }
  return runs.sort().slice(0, 3);
};

const VALID_EFFORTS: readonly TaskEffort[] = ["low", "medium", "high"];
const VALID_CHANNELS: readonly Channel[] = ["web", "feishu"];
const CHANNEL_ROOT_MAX_ARTIFACT_TEXT = 3000;

const formatMoments = (entries: Moment[]): string => {
  if (entries.length === 0) return "没有找到相关记录。";
  return entries
    .map((entry) => {
      const metaParts: string[] = [];
      if (entry.thread_title) metaParts.push(`线索：${entry.thread_title}`);
      if (entry.tags.length > 0) metaParts.push(entry.tags.map((t) => `#${t}`).join(" "));
      const attachParts = entry.attachments.map((a) => {
        if (a.kind === "link") return `[链接] ${a.title || a.domain || a.url || ""}`.trim();
        if (a.kind === "audio") {
          const sec =
            a.duration_ms !== null ? ` ${Math.max(1, Math.round(a.duration_ms / 1000))}s` : "";
          return `[语音${sec}]`;
        }
        if (a.kind === "file") return `[文件] ${a.filename || a.mime_type || ""}`.trim();
        return `[图片]`;
      });
      const header = `- ${entry.happened_at}${metaParts.length > 0 ? `（${metaParts.join(" · ")}）` : ""}`;
      const body = truncate(entry.content, 400);
      const attachLine = attachParts.length > 0 ? `\n  附件：${attachParts.join("；")}` : "";
      return `${header}\n  ${body}${attachLine}`;
    })
    .join("\n");
};

const textResult = (text: string, isError = false) => ({
  output: [{ type: "text" as const, text }],
  ...(isError ? { isError: true as const } : {}),
});

const extractAssistantText = (message: AssistantMessage | undefined): string => {
  if (!message) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
};

const resolveRunKey = async (
  api: Pick<ToolExecutionApi, "snapshot" | "conversationId">,
  context: Context,
): Promise<string> => {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  return String(live?.run?.first ?? live?.run?.taskId ?? 0);
};

const resetBufferForRun = (buf: ShiguangRunBuffer, runKey: string, now: number): void => {
  if (buf.runKey === runKey) return;
  buf.runKey = runKey;
  buf.startedAt = now;
  buf.parts = [];
  buf.conclusion = null;
  buf.memoryVersions = {};
  buf.modifiedMemoryPaths = [];
  buf.publishedArtifactRefs = [];
};

const mutateRunBuffer = async (
  api: ToolExecutionApi,
  context: Context,
  mutator: (buf: ShiguangRunBuffer) => void,
): Promise<void> => {
  const runKey = await resolveRunKey(api, context);
  await api.commit(async (tx) => {
    const buf = await tx.doc(ShiguangRunBufferDoc, api.conversationId);
    resetBufferForRun(buf as unknown as ShiguangRunBuffer, runKey, api.now());
    mutator(buf as unknown as ShiguangRunBuffer);
  }, context);
};

export const attachImportImage = (
  payload: Record<string, unknown>,
  messages: unknown[],
  image: { type: string; data: string },
) => {
  const index = messages.findIndex(
    (item) => item && typeof item === "object" && "role" in item && item.role === "user",
  );
  const user = messages[index] as { content: string } | undefined;
  if (typeof user?.content !== "string") throw new Error("缺少附件消息");
  const block =
    "system" in payload
      ? { type: "image", source: { type: "base64", media_type: image.type, data: image.data } }
      : { type: "image_url", image_url: { url: `data:${image.type};base64,${image.data}` } };
  const attached = [...messages];
  attached[index] = { ...user, content: [{ type: "text", text: user.content }, block] };
  return { ...payload, messages: attached };
};

const refKey = (ref: ArtifactRef) => `${ref.artifact_id}:${ref.version}`;
const formatRefs = (refs: ArtifactRef[]) =>
  refs.map(({ artifact_id, version }) => `${artifact_id} v${version}`).join("、");

const artifactVersion = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const priorArtifactRefs = opt(arr(obj({ artifact_id: str(), version: artifactVersion })));
const inputRefsSchema = artifactRefsSchema.max(20).optional();

const formatTriggerLines = (
  inputs: ShiguangUserInputData[],
  callbacks: ShiguangTaskCallbackData[] = [],
): string[] => [
  ...inputs.map((item) => {
    switch (item.trigger_type) {
      case "user_message":
        return item.trigger_source === "task_reply"
          ? "- 用户在任务线程中追加了指示。"
          : item.channel === "feishu"
            ? "- 用户通过飞书私聊发来一条消息。"
            : "- 用户发来一条主对话消息。";
      case "moment_handoff":
        return `- 用户从拾光引用了 ${item.source_moment_ids.length} 条记录，仅以本次附带的内容作为引用。`;
      case "follow_up_timer":
        return `- 到期跟进预约：${item.display}。请先核查用户是否已完成，若无价值就不要给用户发消息。`;
      case "routine_schedule":
        return "- 定时任务被触发。请执行任务指令；若没有值得打扰用户的事，就不要给用户发消息。";
      case "dreaming":
        return "- 夜间 Dreaming 记忆整理已被触发。";
      default:
        return `- 触发：${item.trigger_type}`;
    }
  }),
  ...inputs.flatMap((item) =>
    item.source_artifact_refs?.length
      ? [`- 引用交付：${formatRefs(item.source_artifact_refs)}`]
      : [],
  ),
  ...callbacks.map(
    (cb) =>
      `- 后台任务回执：[${cb.status}] ${cb.title}（${cb.task_id}）：${truncate(cb.summary, 200)}` +
      (cb.published_artifact_refs?.length
        ? `，已交付：${formatRefs(cb.published_artifact_refs)}`
        : ""),
  ),
];

const readActiveRunInputs = async (
  api: Pick<HookApi, "entries">,
  firstEntryId: number | undefined,
  lastEntryId: number | undefined,
  context: Context,
): Promise<{
  inputs: ShiguangUserInputData[];
  callbacks: ShiguangTaskCallbackData[];
  assistantSteps: number;
  tokensUsed: number;
  triggerLines: string[];
}> => {
  if (firstEntryId === undefined) {
    return { inputs: [], callbacks: [], assistantSteps: 0, tokensUsed: 0, triggerLines: [] };
  }
  const page = await api.entries(
    {
      order: "ascending",
      minEntryId: firstEntryId as never,
      ...(lastEntryId !== undefined ? { maxEntryId: lastEntryId as never } : {}),
    },
    200,
    undefined,
    context,
  );
  const inputs: ShiguangUserInputData[] = [];
  const callbacks: ShiguangTaskCallbackData[] = [];
  let assistantSteps = 0;
  let tokensUsed = 0;
  for (const entry of page.items) {
    if (UserInputEntry.is(entry)) {
      inputs.push(entry.data);
    } else if (TaskCallbackEntry.is(entry)) {
      callbacks.push(entry.data);
    } else if (AssistantEntry.is(entry)) {
      assistantSteps += 1;
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (msg?.usage) {
        tokensUsed += msg.usage.totalTokens || msg.usage.input + msg.usage.output;
      }
    }
  }
  return {
    inputs,
    callbacks,
    assistantSteps,
    tokensUsed,
    triggerLines: formatTriggerLines(inputs, callbacks),
  };
};

const readMeta = async (
  read: Pick<HookApi | ToolExecutionApi, "snapshot" | "conversationId">,
  context: Context,
): Promise<ShiguangSessionMeta> =>
  (await read.snapshot(ShiguangSessionMetaDoc, read.conversationId, context)) ??
  ShiguangSessionMetaDoc.definition.initial();

const resolveLineageFromInputs = (
  meta: ShiguangSessionMeta,
  inputs: ShiguangUserInputData[],
  isFinal: boolean,
): {
  lineage: MessageLineage;
  sourceMomentIds: string[];
  sourceArtifactRefs: ArtifactRef[];
  batchedCount: number;
} => {
  const last = inputs.at(-1);
  const sourceMomentIds =
    inputs.length > 0
      ? [...new Set(inputs.flatMap((item) => item.source_moment_ids ?? []))]
      : [...(meta.sourceMomentIds ?? [])];
  const refs =
    inputs.length > 0
      ? inputs.flatMap((item) => item.source_artifact_refs ?? [])
      : (meta.sourceArtifactRefs ?? []);
  const sourceArtifactRefs = [...new Map(refs.map((ref) => [refKey(ref), ref])).values()];
  const sourceChannel: Channel = last?.channel ?? meta.sourceChannel ?? "web";
  return {
    lineage: {
      turn_id: last?.turn_id ?? meta.turnId ?? newId("turn"),
      trigger_type: last?.trigger_type ?? meta.triggerType,
      trigger_source: last?.trigger_source ?? meta.triggerSource,
      origin_message_id: last?.origin_message_id ?? meta.originMessageId,
      source_channel: sourceChannel,
      is_final: isFinal,
    },
    sourceMomentIds,
    sourceArtifactRefs,
    batchedCount: Math.max(1, inputs.length),
  };
};

/* ------------------------------------------------------------------ */
/* Extension Builder                                                   */
/* ------------------------------------------------------------------ */

export const createShiguangExtension = (host: ShiguangHost): Extension => {
  const momentSearch = defineTool({
    name: "moment_search",
    description: "在拾光时间流中检索一刻及其标签、线索和附件摘要。只读。",
    replay: "safe",
    parameters: obj({
      query: str({ description: "检索关键词" }),
      limit: opt(int({ minimum: 1, maximum: 20, description: "返回条数，默认 8" })),
    }),
    execute: async (args) => {
      const query = args.query.trim();
      if (!query) return textResult("query 不能为空。");
      const entries = await host.searchMoments(query, args.limit ?? 8);
      return textResult(formatMoments(entries));
    },
  });

  const memoryList = defineTool({
    name: "memory_list",
    description: "列出当前所有长期记忆 Markdown 文件的路径与标题。",
    replay: "safe",
    parameters: obj({}),
    execute: async () => {
      const files = await host.listMemoryFiles();
      if (files.length === 0) return textResult("当前没有记忆文件。");
      return textResult(files.map((file) => `- ${file.path} · ${file.title}`).join("\n"));
    },
  });

  const memoryRead = defineTool({
    name: "memory_read",
    description: "读取某个长期记忆 Markdown 文件的全文，包含版本号。",
    replay: "safe",
    parameters: obj({ path: str({ description: "记忆文件路径，如 MEMORY.md" }) }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      const file = await host.readMemoryFile(safe, meta.runId || meta.sessionId);
      if (!file) return textResult(`记忆文件不存在：${args.path}`);
      await mutateRunBuffer(api, context, (buf) => {
        buf.memoryVersions = { ...buf.memoryVersions, [file.path]: file.version };
      });
      return textResult(
        `# ${file.title}（版本 ${file.version}）\n\n${truncate(file.content_md, 14_000)}`,
      );
    },
  });

  const memoryWrite = defineTool({
    name: "memory_write",
    description:
      "主题笔记用 content_md。PROFILE.md 只向 Bot 观察追加，MEMORY.md 只向已有章节追加，均用 append={section,text}，仅记录有来源的事实。先 memory_read 获取版本基线。",
    parameters: obj({
      path: str({ description: "文件路径，如 people/mentor.md" }),
      content_md: opt(str({ description: "完整 Markdown 正文" })),append:opt(obj({section:str(),text:str()})),
      title: opt(str({ description: "可选标题" })),
      expected_version: opt(int({ description: "读到该文件时的版本号" })),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      if(args.append ? args.content_md!==undefined : !args.content_md?.trim())return textResult('请在正文与追加条目中选择一项。',true);
      if(meta.source==='memory_import' && isProtectedMemory(safe))return textResult('导入只能整理独立笔记。',true);
      if (
        meta.importPath &&
        (safe === meta.importPath || safe === "SOUL.md" || /^instructions\//i.test(safe))
      )
        return textResult("保留原始附件和 SOUL.md，请写入独立笔记。", true);
      if (meta.kind === "dreaming" && (safe === "SOUL.md" || /^instructions\//i.test(safe))) {
        return textResult("夜间 Dreaming 禁止修改 SOUL.md 或 instructions/ 下的文件。", true);
      }

      const runKey = await resolveRunKey(api, context);
      const existingBuf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const readVersion =
        existingBuf && existingBuf.runKey === runKey ? existingBuf.memoryVersions[safe] : undefined;
      const expectedVersion = args.expected_version ?? readVersion;

      if(args.append && (!isProtectedMemory(safe)||!readVersion||readVersion!==expectedVersion))return textResult('请先读取对应的核心记忆版本。',true);
      const outcome = await host.writeMemoryFile({
        path: safe,
        contentMd: args.content_md??"",...(args.append?{append:args.append}:{}),
        ...(args.title?.trim() ? { title: args.title.trim() } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        actor: meta.source==="memory_import" ? "import" : meta.kind === "dreaming" ? "dreaming" : "agent",
        sourceRunId: meta.runId || meta.sessionId,
        requireBaselineForExisting: meta.kind === "dreaming" || Boolean(meta.importPath),
      });

      if (outcome.status === "written") {
        await mutateRunBuffer(api, context, (buf) => {
          buf.memoryVersions = { ...buf.memoryVersions, [outcome.path]: outcome.version };
          if (!buf.modifiedMemoryPaths.includes(outcome.path)) {
            buf.modifiedMemoryPaths = [...buf.modifiedMemoryPaths, outcome.path];
          }
          if (meta.kind !== "dreaming") {
            let merged = false;
            const nextParts = buf.parts.map((item) => {
              if (
                !merged &&
                typeof item === "object" &&
                item !== null &&
                !Array.isArray(item) &&
                item.type === "memory_update" &&
                Array.isArray(item.paths)
              ) {
                merged = true;
                const currentPaths = item.paths.filter((p): p is string => typeof p === "string");
                const nextPaths = currentPaths.includes(outcome.path)
                  ? currentPaths
                  : [...currentPaths, outcome.path];
                return copyJson({ type: "memory_update", paths: nextPaths });
              }
              return item;
            });
            buf.parts = merged
              ? nextParts
              : [...nextParts, copyJson({ type: "memory_update", paths: [outcome.path] })];
          }
        });
        return textResult(`已写入记忆文件 ${outcome.path}（版本 ${outcome.version}）。`);
      }

      if (outcome.status === "unchanged") {
        return textResult(`记忆文件 ${outcome.path} 内容未发生变化，未重复写入。`);
      }

      const current = await host.peekMemoryFile(outcome.path);
      return textResult(
        [
          `写入被拒绝：${
            outcome.expected_version === null
              ? "你在本次运行里还没有读过这个文件。"
              : `你依据的版本是 ${outcome.expected_version}，当前已是版本 ${outcome.version}。`
          }`,
          current ? `当前内容：\n${truncate(current.content_md, 4000)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  });

  const memoryDelete = defineTool({
    name: "memory_delete",
    description: "删除已过时或被合并的长期记忆 Markdown 文件（禁止删除核心文件）。",
    parameters: obj({
      path: str(),
      expected_version: opt(int()),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const safe = safeMemoryPath(args.path);
      if (isProtectedMemory(safe) || safe.startsWith("instructions/")) {
        return textResult(`核心或准则记忆文件禁止删除：${safe}`, true);
      }
      const runKey = await resolveRunKey(api, context);
      const existingBuf = await api.snapshot(ShiguangRunBufferDoc, api.conversationId, context);
      const readVersion =
        existingBuf && existingBuf.runKey === runKey ? existingBuf.memoryVersions[safe] : undefined;
      const expectedVersion = args.expected_version ?? readVersion;
      if (expectedVersion === undefined) {
        if (!(await host.peekMemoryFile(safe))) return textResult(`记忆文件不存在：${safe}`);
        return textResult(`删除被拒绝：请先 memory_read 读取 ${safe} 后再删除。`, true);
      }
      const outcome = await host.deleteMemoryFile({
        path: safe,
        expectedVersion,
        actor: meta.kind === "dreaming" ? "dreaming" : "agent",
        sourceRunId: meta.runId || meta.sessionId,
      });
      if (outcome.status === "deleted") return textResult(`已删除记忆文件 ${outcome.path}。`);
      if (outcome.status === "missing") return textResult(`记忆文件不存在：${outcome.path}`);
      return textResult(
        `删除被拒绝：依据版本 ${outcome.expected_version}，当前版本 ${outcome.version}。`,
        true,
      );
    },
  });

  /* ---------------------------------------------------------------- */
  /* Artifacts (explicit atomic delivery)                              */
  /* ---------------------------------------------------------------- */

  const publishArtifactTool = defineTool({
    name: "publish_artifact",
    description:
      "显式发布私有交付。正文与设备路径二选一。修订时必须同时传 artifact_id、创作基线 base_version 和开始修改时看到的 expected_current_version。遇到冲突先核对，禁止自动重试。",
    parameters: obj({
      artifact_id: opt(str({ description: "修订已有交付时传入其 ID" })),
      base_version: opt(artifactVersion),
      expected_current_version: opt(artifactVersion),
      title: str({ description: "产出物标题" }),
      type: oneOf(artifactTypeSchema.options),
      mime_type: opt(str()),
      language: opt(str()),
      summary: opt(str({ description: "一句话产出摘要" })),
      content_text: opt(
        str({ description: "文本/代码/JSON 正文（与 source_machine_path 二选一）" }),
      ),
      source_machine_id: opt(str({ description: "来源设备 ID，省略时仅使用本次任务的专属电脑" })),
      source_machine_path: opt(str({ description: "个人 VPS 工作区相对路径，拉取其内容并发布" })),
      change_note: opt(str({ description: "版本变更说明" })),
    }),
    execute: async (raw, api, context) => {
      const parsed = publishArtifactInputSchema.safeParse(raw);
      if (!parsed.success)
        return textResult(parsed.error.issues[0]?.message ?? "交付参数无效", true);
      const args = parsed.data;
      const { type } = args;
      const meta = await readMeta(api, context);
      if (meta.kind === "channel_root") {
        if (args.source_machine_path?.trim()) {
          return textResult(
            "主对话不直接从 VPS 拉取产出物；请调用 task_start 创建后台任务，由后台工作台读取设备文件并发布。",
            true,
          );
        }
        if ((args.content_text?.length ?? 0) > CHANNEL_ROOT_MAX_ARTIFACT_TEXT) {
          return textResult(
            `主对话仅用于轻量文本交付（≤${CHANNEL_ROOT_MAX_ARTIFACT_TEXT} 字）；长文档请调用 task_start 交由后台任务编写并发布。`,
            true,
          );
        }
      }
      if (args.artifact_id && args.base_version !== undefined) {
        const base = await host.readArtifact(args.artifact_id, args.base_version);
        if (
          !base ||
          base.current_revision.artifact_id !== args.artifact_id ||
          base.current_revision.version !== args.base_version
        ) {
          return textResult("交付基线不存在。", true);
        }
        if (base.artifact.current_version !== args.expected_current_version) {
          return textResult(
            `交付已更新，当前为 v${base.artifact.current_version}，请重新核对版本。`,
            true,
          );
        }
      }
      const source =
        args.source_machine_path?.trim() && args.content_text === undefined
          ? taskMachine(
              await host.machineNodes(),
              meta.homeId,
              args.source_machine_id,
              "read_artifact_bytes",meta.machineRole,
            )
          : null;
      const { artifact, isNew } = await host.publishArtifact({
        ...(args.artifact_id
          ? {
              artifactId: args.artifact_id,
              baseVersion: args.base_version,
              expectedCurrentVersion: args.expected_current_version,
            }
          : {}),
        title: args.title.trim(),
        type,
        ...(args.mime_type?.trim() ? { mimeType: args.mime_type.trim() } : {}),
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(args.summary?.trim() ? { summary: args.summary.trim() } : {}),
        ...(args.content_text !== undefined ? { contentText: args.content_text } : {}),
        ...(source && args.source_machine_path
          ? { sourceMachineId: source.id, sourceMachinePath: args.source_machine_path.trim() }
          : {}),
        ...(args.change_note?.trim() ? { changeNote: args.change_note.trim() } : {}),
        authorizedMachineId: meta.kind === "task" ? meta.homeId : null,
        taskId: meta.kind === "task" ? meta.taskId : null,
        runId: meta.runId || null,
      });

      const ref = { artifact_id: artifact.id, version: artifact.current_version };
      await mutateRunBuffer(api, context, (buf) => {
        if (!buf.publishedArtifactRefs.some((item) => refKey(item) === refKey(ref))) {
          buf.publishedArtifactRefs = [...buf.publishedArtifactRefs, ref];
        }
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "artifact",
            ...ref,
            title: artifact.title,
            artifact_type: artifact.type,
            summary: artifact.summary,
            mime_type: artifact.mime_type,
            size_bytes: artifact.size_bytes,
            task_id: artifact.task_id,
          }),
        ];
      });
      return textResult(
        `已${isNew ? "发布" : "更新"}产出物「${artifact.title}」（id=${artifact.id}, v${artifact.current_version}）。`,
      );
    },
  });

  const listArtifactsTool = defineTool({
    name: "list_artifacts",
    description: "列出已发布的产出物（Artifacts）。",
    replay: "safe",
    parameters: obj({
      type: opt(oneOf(artifactTypeSchema.options)),
      q: opt(str({ description: "按标题或摘要检索" })),
      limit: opt(int({ minimum: 1, maximum: 50 })),
    }),
    execute: async (args) => {
      const items = await host.listArtifacts({
        ...(args.type ? { type: args.type } : {}),
        ...(args.q ? { q: args.q } : {}),
        limit: args.limit ?? 15,
      });
      if (items.length === 0) return textResult("当前没有匹配的产出物。");
      return textResult(
        items
          .map(
            (a) =>
              `- [${a.type}] ${a.title}（id=${a.id}, v${a.current_version}）${a.summary ? `：${a.summary}` : ""}`,
          )
          .join("\n"),
      );
    },
  });

  const readArtifactTool = defineTool({
    name: "read_artifact",
    description: "按交付 ID 和版本读取快照。可传 expected_sha256 核对内容。",
    replay: "safe",
    parameters: obj({
      artifact_id: str(),
      version: artifactVersion,
      expected_sha256: opt(str()),
    }),
    execute: async (args) => {
      const id = args.artifact_id.trim();
      if (!id || !Number.isSafeInteger(args.version) || args.version < 1) {
        return textResult("需要交付 ID 和有效的版本号。", true);
      }
      const detail = await host.readArtifact(id, args.version);
      const rev = detail?.current_revision;
      if (!rev || rev.artifact_id !== id || rev.version !== args.version) {
        return textResult(`交付版本不存在：${id} v${args.version}`, true);
      }
      if (
        args.expected_sha256 !== undefined &&
        (!rev.sha256 || rev.sha256.toLowerCase() !== args.expected_sha256.trim().toLowerCase())
      ) {
        return textResult("交付内容的 SHA-256 与预期不一致。", true);
      }
      if (rev.content_text !== null) {
        return textResult(
          `# ${rev.title} (id=${rev.artifact_id}, v${rev.version})\n\n${truncate(rev.content_text, 14_000)}`,
        );
      }
      return textResult(
        `产出物「${rev.title}」(id=${rev.artifact_id}, v${rev.version}) 为二进制文件 (${rev.mime_type}, ${rev.size_bytes} bytes)，下载路径：${rev.download_url}`,
      );
    },
  });

  /* ---------------------------------------------------------------- */
  /* Personal VPS Machine tools                                        */
  /* ---------------------------------------------------------------- */

  const deviceListTool = defineTool({
    name: "device_list",
    description:
      "列出设备及其 ID、用途、状态和能力。只有明确指定目标时才将其 ID 传给 machine_*；不得在失败时换机。",
    replay: "safe",
    parameters: obj({}),
    execute: async () =>
      textResult(
        JSON.stringify(
          (await host.machineNodes()).map(
            ({ id, name, role, trust_mode, status, enabled, capabilities }) => ({
              id,
              name,
              role,
              trust_mode,
              status,
              enabled,
              capabilities,
            }),
          ),
        ),
      ),
  });
  const nodeId = opt(str({ description: "device_list 返回的设备 ID，缺省只用本次任务的专属电脑" }));
  const machineListTool = defineTool({
    name: "machine_list",
    description: "列出个人 VPS 工作区内的文件与目录（只读）。",
    replay: "safe",
    parameters: obj({
      node_id: nodeId,
      path: opt(str({ description: "相对路径，默认 ." })),
      recursive: opt(bool()),
      max_entries: opt(int({ minimum: 1, maximum: 500 })),
    }),
    execute: async (args, api, context) => {
      try {
        const meta=await readMeta(api,context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "list",meta.machineRole,
        );

        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineList({
          nodeId: node.id,binding:{id:node.id,role:node.role},
          path: args.path ?? ".",
          recursive: args.recursive ?? false,
          maxEntries: args.max_entries ?? 200,
        });
        if (res.entries.length === 0) return textResult(label + `目录 ${res.path} 为空。`);
        const lines = res.entries.map(
          (e) => `${e.kind === "dir" ? "[DIR]" : "[FILE]"} ${e.path} (${e.sizeBytes}B)`,
        );
        if (res.truncated) lines.push("...（已截断）");
        return textResult(label + lines.join("\n"));
      } catch (err) {
        return textResult(
          `VPS 调用失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  });

  const machineReadTool = defineTool({
    name: "machine_read",
    description: "读取个人 VPS 工作区内的文件内容（只读）。",
    replay: "safe",
    parameters: obj({
      node_id: nodeId,
      path: str({ description: "相对工作区的文件路径" }),
      offset: opt(int({ minimum: 0 })),
      max_bytes: opt(int({ minimum: 1, maximum: 262_144 })),
    }),
    execute: async (args, api, context) => {
      try {
        const meta=await readMeta(api,context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "read",meta.machineRole,
        );

        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineRead({
          nodeId: node.id,binding:{id:node.id,role:node.role},
          path: args.path,
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.max_bytes !== undefined ? { maxBytes: args.max_bytes } : {}),
        });
        return textResult(
          `${label}${truncate(res.content, 16_000)}${res.truncated ? "\n\n...（内容已截断）" : ""}`,
        );
      } catch (err) {
        return textResult(
          `VPS 读取失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  });

  const machineWriteTool = defineTool({
    name: "machine_write",
    description: "在个人 VPS 工作区内写入文件。按设备信任策略审批。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      path: str({ description: "相对工作区的文件路径" }),
      content: str(),
      append: opt(bool()),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      try {
        const meta=await readMeta(api,context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "write",meta.machineRole,
        );
        if (machineApproval(node, "write", args.path) && !approvalId)
          return textResult("设备权限已变化，请重新发起审批。", true);
        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineWrite({
          nodeId: node.id,binding:{id:node.id,role:node.role},
          path: args.path,
          content: args.content,
          createDirs: true,
          append: args.append ?? false,
        });
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: true, ...res });
        }
        return textResult(label + `已写入工作区 ${res.path}（${res.bytesWritten} bytes）。`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`VPS 写入失败：${message}`, true);
      }
    },
  });

  const machineExecTool = defineTool({
    name: "machine_exec",
    description: "在个人 VPS 工作区内执行 Shell 命令。按设备信任策略审批。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      command: str({ description: "Shell 命令" }),
      cwd: opt(str({ description: "相对工作区的子目录" })),
      timeout_ms: opt(int({ minimum: 100, maximum: 120_000 })),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      try {
        const meta=await readMeta(api,context);
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          args.node_id,
          "exec",meta.machineRole,
        );
        if (machineApproval(node, "exec", args.command) && !approvalId)
          return textResult("设备权限已变化，请重新发起审批。", true);
        const label = `${node.name} (${node.id})\n`;
        const res = await host.machineExec({
          nodeId: node.id,binding:{id:node.id,role:node.role},
          command: args.command,
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        });
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, {
            ok: res.exitCode === 0,
            exitCode: res.exitCode,
            timedOut: res.timedOut,
            durationMs: res.durationMs,
          });
        }
        const summary = [
          `exitCode=${res.exitCode ?? "null"} durationMs=${res.durationMs}${res.timedOut ? " [TIMED OUT]" : ""}${res.truncated ? " [TRUNCATED]" : ""}`,
          res.stdout ? `STDOUT:\n${truncate(res.stdout, 8_000)}` : "",
          res.stderr ? `STDERR:\n${truncate(res.stderr, 4_000)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        return textResult(label + summary, res.exitCode !== 0 || res.timedOut);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`VPS 执行失败：${message}`, true);
      }
    },
  });

  const browserHandoff =
    "用户已接管，请暂停该设备的自动化。请用户在「设置 → 能力 → 设备」完成操作并显式交还控制权，关闭画面不会交还。";
  const machineBrowserTool = defineTool({
    name: "machine_browser",
    description:
      "操作声明 browser 能力的设备。先 snapshot 获取元素引用，登录和验证用 handoff 交给用户。",
    replay: "unsafe",
    parameters: obj({
      node_id: nodeId,
      action: oneOf(browserActions),
      spaceId: opt(int({ minimum: 1, maximum: 2, description: "1 持久（默认），2 临时" })),
      name: opt(str({ maxLength: 120 })),
      url: opt(
        str({ maxLength: 4096, description: "open 可选、navigate 必填的公开 HTTP(S) 网页地址" }),
      ),
      ref: opt(str({ maxLength: 256, description: "click / fill 的快照元素引用" })),
      text: opt(str({ maxLength: 8192, description: "fill 的内容，禁止填写登录凭据或验证码" })),
    }),
    execute: async (args, api, context) => {
      const checkpoint = api.checkpoint as
        | {
            handoffId?: string;
            nodeId?: string;
            nodeName?: string;
            spaceId?: 1 | 2;
            expiresAt?: number;
          }
        | undefined;
      if (checkpoint?.handoffId) {
        const meta = await readMeta(api, context);
        const label = `${checkpoint.nodeName ?? ""} (${checkpoint.nodeId ?? ""})\n`;
        const state = await api.readSignal(BrowserHandoffSignal, checkpoint.handoffId, context);
        const decision =
          state?.kind === "expired" || (checkpoint.expiresAt ?? Infinity) <= api.now()
            ? "expired"
            : state?.kind === "value" && state.value.released
              ? "released"
              : "cancelled";
        const finalized = await host.finalizeBrowserHandoff?.(
          checkpoint.handoffId,
          decision,
          api.now(),
        );
        const effectiveStatus = finalized?.status ?? decision;
        if (meta.kind === "task" && effectiveStatus === "released") {
          await host.updateRunStatus(meta.runId, "running", api.now());
          await host.syncTaskParts(meta.taskId);
        }
        if (effectiveStatus === "released") {
          return textResult(
            `${label}用户已显式交还浏览器控制权（空间 ${checkpoint.spaceId ?? 1}），可继续操作。`,
          );
        }
        if (effectiveStatus === "expired") {
          return textResult(
            `${label}浏览器接管已过期，控制权尚未交还，请勿继续自动化。`,
            true,
          );
        }
        return textResult(`${label}浏览器接管已取消，未恢复操作。`, true);
      }

      const approvalId = await api.memo<string>("approvalId", context);
      let label = "";
      try {
        const meta = await readMeta(api, context);
        const { node, input, approval } = taskBrowser(
          await host.machineNodes(),
          meta.homeId,
          args,
          meta.machineRole,
        );
        label = `${node.name} (${node.id})\n`;
        if (approval && !approvalId)
          return textResult(label + "设备权限已变化，请重新发起审批。", true);
        const result = await host.machineBrowser(node.id, input, { id: node.id, role: node.role });
        if (approvalId) await host.recordApprovalExecution(approvalId, { ok: true });
        if (
          input.action === "handoff" &&
          meta.kind === "task" &&
          host.createBrowserHandoffIfAbsent
        ) {
          const handoffId = await api.memo("browserHandoffId", newId("bh"), context);
          const expiresAt = await api.memo(
            "browserHandoffExpiresAt",
            api.now() + 30 * 60_000,
            context,
          );
          const spaceId: 1 | 2 = input.spaceId === 2 ? 2 : 1;
          const canView = Boolean(node.capabilities?.includes("browser.view"));
          const canRelease = Boolean(node.capabilities?.includes("view.release"));
          const inserted = await host.createBrowserHandoffIfAbsent({
            id: handoffId,
            nodeId: node.id,
            nodeName: node.name,
            spaceId,
            sessionId: meta.sessionId,
            taskId: meta.taskId,
            runId: meta.runId || null,
            toolTaskId: Number(api.taskId),
            canView,
            canRelease,
            expiresAt,
          });
          if (inserted) {
            await host.updateRunStatus(meta.runId, "waiting", api.now());
            await host.syncTaskParts(meta.taskId);
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            const inputs = host.readRunInputs
              ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
              : [];
            const { lineage } = resolveLineageFromInputs(meta, inputs, false);
            const handoffPart: MessagePart = {
              type: "browser_handoff",
              handoff_id: handoffId,
              node_id: node.id,
              node_name: node.name,
              space_id: spaceId,
              task_id: meta.taskId,
              run_id: meta.runId || null,
              can_view: canView,
              can_release: canRelease,
              status: "waiting",
              expires_at: new Date(expiresAt).toISOString(),
            };
            await Promise.all([
              host.postOutboxMessage({
                channel: `task:${meta.taskId}`,
                sourceChannel: meta.targetChannel,
                parts: [handoffPart],
                notified: false,
                isFinal: false,
                lineage,
                runAnswerId: `bh:${handoffId}`,
              }),
              host.postOutboxMessage({
                channel: `chat:${meta.targetChannel}`,
                sourceChannel: meta.targetChannel,
                parts: [handoffPart],
                notified: true,
                isFinal: false,
                lineage: { ...lineage, source_channel: meta.targetChannel },
                runAnswerId: `bh:${handoffId}:chat`,
              }),
            ]);
          }
          return {
            kind: "sleep",
            checkpoint: {
              handoffId,
              nodeId: node.id,
              nodeName: node.name,
              spaceId,
              expiresAt,
            },
            signals: [BrowserHandoffSignal.key(handoffId)],
            until: expiresAt,
          };
        }
        const userControlled =
          input.action === "handoff" ||
          (input.action === "list" && result.text === "user") ||
          result.spaces?.some((space) => space.ownership === "user");
        const lines = [userControlled ? browserHandoff : "", result.text];
        if (result.spaces) lines.push(JSON.stringify(result.spaces));
        return textResult(label + lines.filter(Boolean).join("\n"));
      } catch (error) {
        if (approvalId) await host.recordApprovalExecution(approvalId, { ok: false });
        const message = error instanceof Error ? error.message : String(error);
        if (/user controls this device|view\.release|用户已接管/i.test(message)) {
          return textResult(label + browserHandoff, true);
        }
        return textResult(label + `浏览器调用失败：${message}`, true);
      }
    },
  });

  /* ---------------------------------------------------------------- */
  /* MCP Tools                                                         */
  /* ---------------------------------------------------------------- */

  const mcpListToolsTool = defineTool({
    name: "mcp_list_tools",
    description: "列出已启用的 MCP 服务及其可用工具。",
    replay: "safe",
    parameters: obj({
      server_id: opt(str({ description: "可选：只查询指定 MCP 服务 ID" })),
    }),
    execute: async (args) => {
      const servers = (await host.listMcpServersInfo()).filter(
        (s) => s.enabled && (!args.server_id || s.id === args.server_id),
      );
      if (servers.length === 0) return textResult("当前没有已启用的 MCP 服务。");
      const lines: string[] = [];
      for (const s of servers) {
        try {
          const tools = await host.listMcpToolsForServer(s.id);
          lines.push(`## ${s.name} (server_id=${s.id}, requireApproval=${s.requireApproval})`);
          if (tools.length === 0) lines.push("  （无工具）");
          for (const t of tools) {
            lines.push(`  - ${t.name}${t.description ? `：${t.description}` : ""}`);
          }
        } catch (err) {
          lines.push(
            `## ${s.name} (server_id=${s.id}) — 获取失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  const mcpCallToolDef = defineTool({
    name: "mcp_call",
    description:
      "调用已启用 MCP 服务上的工具。若该服务开启了「需要审批」，系统会挂起等待人工确认后再执行。",
    replay: "safe",
    parameters: obj({
      server_id: str({ description: "MCP 服务 ID" }),
      tool_name: str({ description: "工具名" }),
      arguments_json: opt(str({ description: "JSON 字符串形式的工具参数，默认 {}" })),
    }),
    execute: async (args, api, context) => {
      const approvalId = await api.memo<string>("approvalId", context);
      let parsedArgs: Record<string, unknown> = {};
      if (args.arguments_json?.trim()) {
        try {
          const raw = JSON.parse(args.arguments_json);
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            parsedArgs = raw as Record<string, unknown>;
          }
        } catch {
          return textResult("arguments_json 不是合法 JSON 对象。", true);
        }
      }
      try {
        const res = await host.callMcpTool(
          args.server_id.trim(),
          args.tool_name.trim(),
          parsedArgs,
        );
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, {
            ok: !res.isError,
            preview: truncate(res.text, 500),
          });
        }
        return textResult(truncate(res.text, 12_000), res.isError);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (approvalId) {
          await host.recordApprovalExecution(approvalId, { ok: false, error: message });
        }
        return textResult(`MCP 调用失败：${message}`, true);
      }
    },
  });

  /* ---------------------------------------------------------------- */
  /* Tasks 5-toolset (channel_root only) & Schedules 5-toolset         */
  /* ---------------------------------------------------------------- */

  const taskStartTool = defineTool({
    name: "task_start",
    description:
      "创建一次性后台任务并加入派发队列，立即返回 task_id（非阻塞）。只传提炼后的事实与引用，禁拷贝整段聊天记录。",
    parameters: obj({
      title: str({ description: "简短任务标题" }),
      prompt: str({ description: "完整且自包含的任务指令与必要背景" }),
      effort: opt(str({ description: "执行档位：low | medium | high（默认 medium）" })),
      expected_outputs: opt(arr(str({ description: "预期交付物说明" }))),
      prior_artifact_refs: priorArtifactRefs,
    }),
    execute: async (args, api, context) => {
      const refs = inputRefsSchema.safeParse(args.prior_artifact_refs);
      if (!refs.success) return textResult("请提供最多 20 个不重复的交付版本引用。", true);
      const title = args.title.trim();
      const prompt = args.prompt.trim();
      if (!title || !prompt) return textResult("title 与 prompt 都不能为空。", true);
      const rawEffort = args.effort?.trim();
      const effort: TaskEffort =
        rawEffort && (VALID_EFFORTS as readonly string[]).includes(rawEffort)
          ? (rawEffort as TaskEffort)
          : "medium";
      if (rawEffort && !(VALID_EFFORTS as readonly string[]).includes(rawEffort)) {
        return textResult("effort 只能是 low、medium 或 high。", true);
      }

      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const inputs = host.readRunInputs
        ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
        : [];
      const { lineage } = resolveLineageFromInputs(meta, inputs, false);
      const originChannel = meta.targetChannel ?? lineage.source_channel;

      const started = await host.startTask({
        title,
        prompt,
        effort,
        originChannel,
        targetChannel: originChannel,
        ...(args.expected_outputs ? { expectedOutputs: args.expected_outputs } : {}),
        ...(refs.data ? { priorArtifactRefs: refs.data } : {}),
        turnId: lineage.turn_id,
        originMessageId: lineage.origin_message_id,
      });

      await mutateRunBuffer(api, context, (buf) => {
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "task_status",
            task_id: started.task.id,
            title: started.task.title,
            status: started.task.status,
            summary: started.task.latest_conclusion?.summary ?? "已进入后台队列",
          }),
        ];
      });
      return textResult(
        `已创建后台任务 ${started.task.id}（${started.task.title}，档位=${effort}，状态=${started.status}），完成后会回流到此会话。`,
      );
    },
  });

  const taskListTool = defineTool({
    name: "task_list",
    description: "查询全局任务与最近结论摘要（支持跨端查找已有任务以便续聊）。",
    replay: "safe",
    parameters: obj({
      query: opt(str({ description: "按标题或内容关键词检索" })),
      status: opt(str({ description: "queued | running | waiting | done | failed | cancelled" })),
      kind: opt(str({ description: "one_off | routine" })),
      limit: opt(int({ minimum: 1, maximum: 30 })),
    }),
    execute: async (args) => {
      const tasks = await host.listTasks({
        ...(args.query?.trim() ? { query: args.query.trim() } : {}),
        ...(args.status ? { status: args.status as TaskStatus } : {}),
        ...(args.kind ? { kind: args.kind as Task["kind"] } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      if (tasks.length === 0) return textResult("没有符合条件的任务。");
      return textResult(
        tasks
          .map(
            (t) =>
              `- [${t.status}] ${t.title}（${t.id}，${t.kind}，档位=${t.effort}，来源=${t.origin_channel}）：${t.summary}`,
          )
          .join("\n"),
      );
    },
  });

  const taskGetTool = defineTool({
    name: "task_get",
    description: "读取单条任务详情：目标、状态、步骤轨迹、关联产出物与最近几轮对话。",
    replay: "safe",
    parameters: obj({
      task_id: str({ description: "任务 ID" }),
      limit: opt(int({ minimum: 1, maximum: 50 })),
      cursor: opt(str()),
    }),
    execute: async (args) => {
      const detail = await host.getTaskDetail(args.task_id.trim(), {
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
      });
      if (!detail) return textResult(`任务不存在：${args.task_id}`, true);
      const { task, messages, artifacts, runs } = detail;
      const lines = [
        `# ${task.title}（${task.id}）`,
        `- 状态：${task.status} · 类型：${task.kind} · 档位：${task.effort}`,
        `- 来源：${task.origin_channel} · 目标回流：${task.target_channel}`,
        `- 指令：${truncate(task.prompt, 1200)}`,
      ];
      if (task.latest_conclusion) {
        lines.push(
          `- 最新结论（${task.latest_conclusion.kind}）：${truncate(task.latest_conclusion.summary, 800)}`,
        );
      }
      if (artifacts.length > 0) {
        lines.push(
          `- 关联产出物：${artifacts.map((a) => `${a.title}(${a.artifact_id}, v${a.version})`).join("、")}`,
        );
      }
      if (runs.length > 0) {
        lines.push(
          `- 最近运行：${runs
            .slice(0, 5)
            .map((r) => `${r.id}[${r.status}]`)
            .join("、")}`,
        );
      }
      if (messages.length > 0) {
        lines.push("- 最近消息：");
        for (const msg of messages.slice(-6)) {
          const text = msg.parts
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join(" ");
          if (text) lines.push(`  - ${truncate(text, 300)}`);
        }
      }
      return textResult(lines.join("\n"));
    },
  });

  const taskUpdateTool = defineTool({
    name: "task_update",
    description:
      "向排队/运行中任务发送中途指令（steer 软纠偏保进度 / enqueue 完成后追加），或唤醒已 done 的一次性任务原会话续聊。仅代表指令已提交，不代表已完成。",
    parameters: obj({
      task_id: str({ description: "目标任务 ID" }),
      message: str({ description: "纠偏、追加或续聊内容" }),
      strategy: opt(str({ description: "steer（默认，软纠偏）| enqueue（完成后追加）" })),
      prior_artifact_refs: priorArtifactRefs,
    }),
    execute: async (args, api, context) => {
      const refs = inputRefsSchema.safeParse(args.prior_artifact_refs);
      if (!refs.success) return textResult("请提供最多 20 个不重复的交付版本引用。", true);
      const taskId = args.task_id.trim();
      const message = args.message.trim();
      if (!taskId || !message) return textResult("task_id 与 message 都不能为空。", true);
      const rawStrategy = args.strategy?.trim();
      if (rawStrategy && rawStrategy !== "steer" && rawStrategy !== "enqueue") {
        return textResult("strategy 只能是 steer 或 enqueue。", true);
      }
      const strategy: TaskUpdateStrategy = rawStrategy === "enqueue" ? "enqueue" : "steer";
      const meta = await readMeta(api, context);
      const res = await host.updateTask(taskId, {
        message,
        strategy,
        callerChannel: meta.targetChannel ?? meta.sourceChannel,
        ...(refs.data ? { priorArtifactRefs: refs.data } : {}),
      });
      if (!res.ok) return textResult(res.note, true);
      return textResult(
        `已向任务 ${taskId} 提交指令（方式=${res.mode}，当前状态=${res.status ?? "unknown"}）：${res.note}（注意：尚未执行完成，请勿提前宣称已完成）。`,
      );
    },
  });

  const taskCancelTool = defineTool({
    name: "task_cancel",
    description: "硬中止排队中或运行中的任务并拒绝其未决审批。仅代表已发起中止。",
    parameters: obj({
      task_id: str({ description: "目标任务 ID" }),
      reason: opt(str({ description: "取消原因" })),
    }),
    execute: async (args) => {
      const taskId = args.task_id.trim();
      if (!taskId) return textResult("task_id 不能为空。", true);
      const res = await host.cancelTask(taskId, args.reason?.trim() || undefined);
      if (!res.ok) return textResult(res.note, true);
      return textResult(`已中止任务 ${taskId}（取消运行数=${res.cancelledRuns}）：${res.note}`);
    },
  });

  const scheduleListTool = defineTool({
    name: "schedule_list",
    description: "列出所有定时触发规则（含 once、cron 与受保护的系统节律及其下次触发时刻）。",
    replay: "safe",
    parameters: obj({
      enabled: opt(bool()),
      kind: opt(str({ description: "once | cron" })),
      limit: opt(int({ minimum: 1, maximum: 50 })),
    }),
    execute: async (args) => {
      if (args.kind && args.kind !== "once" && args.kind !== "cron") {
        return textResult("kind 只能是 once 或 cron。", true);
      }
      const items = await host.listSchedules({
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.kind ? { kind: args.kind as TriggerKind } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      if (items.length === 0) return textResult("当前没有匹配的定时规则。");
      return textResult(
        items
          .map((s) => {
            const spec =
              s.trigger_kind === "cron"
                ? `cron=${s.cron_expr ?? ""}`
                : `once=${s.fire_at ? new Date(s.fire_at).toISOString() : ""}`;
            const next = s.next_fire_at ? new Date(s.next_fire_at).toISOString() : "无";
            const flags = `${s.enabled ? "启用" : "停用"}${s.is_system ? " · 系统内置" : ""}`;
            return `- [${flags}] ${s.title}（schedule_id=${s.id}, ${spec}, 推送端=${s.target_channel}, 档位=${s.effort}, 下次=${next}）`;
          })
          .join("\n"),
      );
    },
  });

  const scheduleGetTool = defineTool({
    name: "schedule_get",
    description: "查看单条定时规则的完整配置、目标 Channel 与最近运行记录。",
    replay: "safe",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
    }),
    execute: async (args) => {
      const detail = await host.getScheduleDetail(args.schedule_id.trim());
      if (!detail) return textResult(`定时规则不存在：${args.schedule_id}`, true);
      const { trigger, task, recent_runs } = detail;
      const lines = [
        `# ${task.title}（schedule_id=${trigger.id}, task_id=${task.id}）`,
        `- 类型：${trigger.trigger_kind} · 状态：${trigger.enabled ? "启用" : "停用"}${task.is_system ? " · 系统内置（禁止删除）" : ""}`,
        trigger.trigger_kind === "cron"
          ? `- Cron：${trigger.cron_expr ?? "未设"}（${trigger.timezone}）`
          : `- 触发时刻：${trigger.fire_at ? new Date(trigger.fire_at).toISOString() : "未设"}（${trigger.timezone}）`,
        `- 推送端：${trigger.target_channel} · 档位：${task.effort} · 重叠策略：${trigger.overlap_policy}`,
        `- 下次触发：${trigger.next_fire_at ? new Date(trigger.next_fire_at).toISOString() : "无"}`,
        `- 指令：${truncate(task.prompt, 1000)}`,
      ];
      if (recent_runs.length > 0) {
        lines.push(
          `- 最近运行：${recent_runs
            .slice(0, 5)
            .map((r) => `${r.id}[${r.status}]`)
            .join("、")}`,
        );
      }
      return textResult(lines.join("\n"));
    },
  });

  const scheduleCreateTool = defineTool({
    name: "schedule_create",
    description:
      "创建单次预约（once）或周期定时任务（cron）。周期任务未传 confirm=true 时先返回频率与未来 3 次触发时刻预览，确认后再带 confirm=true 落库。",
    parameters: obj({
      title: str({ description: "简短标题" }),
      prompt: str({ description: "触发时要执行的完整指令" }),
      schedule: obj({
        kind: str({ description: "once | cron" }),
        expression: opt(str({ description: "5 字段 cron 表达式（kind=cron 时必填）" })),
        at: opt(str({ description: "ISO-8601 触发时刻（kind=once 时必填）" })),
        timezone: opt(str({ description: "IANA 时区，默认随用户设置" })),
      }),
      target_channel: opt(str({ description: "web | feishu（默认当前所在端）" })),
      effort: opt(str({ description: "low | medium | high（默认 medium）" })),
      confirm: opt(bool({ description: "周期任务预览后传 true 正式落库" })),
    }),
    execute: async (args, api, context) => {
      const meta = await readMeta(api, context);
      const title = args.title.trim();
      const prompt = args.prompt.trim();
      if (!title || !prompt) return textResult("title 与 prompt 都不能为空。", true);

      const rawKind = args.schedule.kind.trim();
      if (rawKind !== "once" && rawKind !== "cron") {
        return textResult("schedule.kind 只能是 once 或 cron。", true);
      }
      const triggerKind = rawKind as TriggerKind;
      const timezone = args.schedule.timezone?.trim() || meta.timezone;

      const rawChannel = args.target_channel?.trim();
      if (rawChannel && !(VALID_CHANNELS as readonly string[]).includes(rawChannel)) {
        return textResult("target_channel 只能是 web 或 feishu。", true);
      }
      const targetChannel: Channel = rawChannel ? (rawChannel as Channel) : meta.targetChannel;

      const rawEffort = args.effort?.trim();
      if (rawEffort && !(VALID_EFFORTS as readonly string[]).includes(rawEffort)) {
        return textResult("effort 只能是 low、medium 或 high。", true);
      }
      const effort: TaskEffort = rawEffort ? (rawEffort as TaskEffort) : "medium";

      if (triggerKind === "cron") {
        const cronExpr = args.schedule.expression?.trim();
        if (!cronExpr || !isValidCron(cronExpr)) {
          return textResult("kind=cron 时必须提供合法的 5 字段 expression。", true);
        }
        const runs = previewRuns([cronExpr], timezone);
        if (args.confirm !== true) {
          return textResult(
            `待确认的周期安排：「${title}」\n频率：${cronExpr}（${timezone}） · 推送端：${targetChannel} · 档位：${effort}\n未来 3 次运行：${runs.join("、")}\n请向用户复述确认后，再带 confirm=true 调用一次。`,
          );
        }
        const created = await host.createSchedule({
          title,
          prompt,
          triggerKind: "cron",
          cronExpr,
          timezone,
          targetChannel,
          effort,
        });
        return textResult(
          `已创建周期任务「${created.task.title}」（schedule_id=${created.trigger.id}，${cronExpr}，推送端=${targetChannel}）。`,
        );
      }

      const atRaw = args.schedule.at?.trim();
      const fireAt = atRaw ? Date.parse(atRaw) : Number.NaN;
      if (!Number.isFinite(fireAt)) {
        return textResult("kind=once 时必须提供合法的 ISO-8601 at 时间。", true);
      }
      if (fireAt < api.now()) {
        return textResult("schedule.at 不能早于当前时间。", true);
      }
      const created = await host.createSchedule({
        title,
        prompt,
        triggerKind: "once",
        fireAt,
        timezone,
        targetChannel,
        effort,
      });
      return textResult(
        `已创建单次预约「${created.task.title}」（schedule_id=${created.trigger.id}，触发时刻=${new Date(fireAt).toISOString()}，推送端=${targetChannel}）。`,
      );
    },
  });

  const scheduleUpdateTool = defineTool({
    name: "schedule_update",
    description:
      "修改定时规则、启停（enabled=false/true）、档位或推送目标 Channel。改时间时需整块替换 schedule。",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
      title: opt(str()),
      prompt: opt(str()),
      schedule: opt(
        obj({
          kind: str({ description: "once | cron" }),
          expression: opt(str()),
          at: opt(str()),
          timezone: opt(str()),
        }),
      ),
      enabled: opt(bool()),
      target_channel: opt(str({ description: "web | feishu" })),
      effort: opt(str({ description: "low | medium | high" })),
    }),
    execute: async (args, api, context) => {
      const scheduleId = args.schedule_id.trim();
      if (!scheduleId) return textResult("schedule_id 不能为空。", true);
      const meta = await readMeta(api, context);

      const patch: Parameters<ShiguangHost["updateSchedule"]>[1] = {};
      if (args.title !== undefined) patch.title = args.title.trim();
      if (args.prompt !== undefined) patch.prompt = args.prompt.trim();
      if (args.enabled !== undefined) patch.enabled = args.enabled;
      if (args.target_channel !== undefined) {
        const ch = args.target_channel.trim();
        if (!(VALID_CHANNELS as readonly string[]).includes(ch)) {
          return textResult("target_channel 只能是 web 或 feishu。", true);
        }
        patch.targetChannel = ch as Channel;
      }
      if (args.effort !== undefined) {
        const ef = args.effort.trim();
        if (!(VALID_EFFORTS as readonly string[]).includes(ef)) {
          return textResult("effort 只能是 low、medium 或 high。", true);
        }
        patch.effort = ef as TaskEffort;
      }
      if (args.schedule) {
        const rawKind = args.schedule.kind.trim();
        if (rawKind !== "once" && rawKind !== "cron") {
          return textResult("schedule.kind 只能是 once 或 cron。", true);
        }
        patch.triggerKind = rawKind as TriggerKind;
        patch.timezone = args.schedule.timezone?.trim() || meta.timezone;
        if (rawKind === "cron") {
          const expr = args.schedule.expression?.trim();
          if (!expr || !isValidCron(expr)) {
            return textResult("kind=cron 时必须提供合法的 5 字段 expression。", true);
          }
          patch.cronExpr = expr;
          patch.fireAt = null;
        } else {
          const atRaw = args.schedule.at?.trim();
          const fireAt = atRaw ? Date.parse(atRaw) : Number.NaN;
          if (!Number.isFinite(fireAt)) {
            return textResult("kind=once 时必须提供合法的 ISO-8601 at 时间。", true);
          }
          patch.fireAt = fireAt;
          patch.cronExpr = null;
        }
      }

      const updated = await host.updateSchedule(scheduleId, patch);
      if (!updated) return textResult(`定时规则不存在：${scheduleId}`, true);
      return textResult(
        `已更新定时规则 ${updated.trigger.id}（${updated.task.title}，enabled=${updated.trigger.enabled}，推送端=${updated.trigger.target_channel}）。`,
      );
    },
  });

  const scheduleRemoveTool = defineTool({
    name: "schedule_remove",
    description: "删除用户自建的定时任务规则（禁止删除系统内置节律）。",
    parameters: obj({
      schedule_id: str({ description: "定时规则 ID" }),
    }),
    execute: async (args) => {
      const scheduleId = args.schedule_id.trim();
      if (!scheduleId) return textResult("schedule_id 不能为空。", true);
      const res = await host.removeSchedule(scheduleId);
      if (!res.ok) {
        if (res.reason === "is_system") {
          return textResult(
            "系统内置节律受保护，禁止删除；可用 schedule_update 调整时间、推送端或启停。",
            true,
          );
        }
        return textResult(`定时规则不存在：${scheduleId}`, true);
      }
      return textResult(`已删除定时规则 ${scheduleId}。`);
    },
  });

  const webSearchTool = defineTool({
    name: "web_search",
    description: "联网搜索公开信息（需要配置 Tavily）。",
    replay: "safe",
    parameters: obj({ query: str() }),
    execute: async (args) => textResult(truncate(await host.searchWeb(args.query.trim()), 8_000)),
  });

  const webFetchTool = defineTool({
    name: "web_fetch",
    description: "读取网页正文纯文本（只读）。",
    replay: "safe",
    parameters: obj({ url: str() }),
    execute: async (args) => textResult(truncate(await host.fetchPage(args.url.trim()), 12_000)),
  });

  const sendMessageTool = defineTool({
    name: "send_message",
    description: "在本次产出里追加一段说明文字（并入同一条消息）。",
    parameters: obj({ markdown: str() }),
    execute: async (args, api, context) => {
      const markdown = args.markdown.trim();
      if (!markdown) return textResult("markdown 不能为空。");
      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const inputs = host.readRunInputs
        ? await host.readRunInputs(api.conversationId, live?.run?.first, undefined)
        : [];
      const { sourceMomentIds, sourceArtifactRefs } = resolveLineageFromInputs(meta, inputs, false);
      await mutateRunBuffer(api, context, (buf) => {
        buf.parts = [
          ...buf.parts,
          copyJson({
            type: "text",
            text: markdown,
            ...(sourceMomentIds.length > 0 ? { source_moment_ids: sourceMomentIds } : {}),
            ...(sourceArtifactRefs.length ? { source_artifact_refs: sourceArtifactRefs } : {}),
          }),
        ];
      });
      return textResult("已并入本次产出。");
    },
  });

  const reportResultTool = defineTool({
    name: "report_result",
    description: "结束本轮运行并交付结论。summary 必填；user_facing_message 决定是否投递给用户。",
    parameters: obj({
      kind: opt(str()),
      summary: opt(str()),
      user_facing_message: opt(str()),
      question: opt(obj({ text: str(), options: opt(arr(str())) })),
    }),
    execute: async (args, api, context) => {
      const kind = args.kind ?? "";
      if (!["success", "partial", "degraded", "failed"].includes(kind)) {
        return textResult("kind 只能是 success、partial、degraded 或 failed。", true);
      }
      const summary = (args.summary ?? "").trim();
      if (!summary) return textResult("summary 不能为空。", true);
      const userFacing = (args.user_facing_message ?? "").trim();
      const questionText = args.question?.text.trim() ?? "";
      const questionOptions = Array.isArray(args.question?.options)
        ? args.question.options.map((item) => item.trim()).filter(Boolean)
        : [];
      const meta = await readMeta(api, context);
      await mutateRunBuffer(api, context, (buf) => {
        buf.conclusion = {
          kind: kind as ProductionKind,
          summary,
          user_facing_message: userFacing.length > 0 ? userFacing : null,
        };
        if (questionText) {
          buf.parts = [
            ...buf.parts,
            copyJson({
              type: "question",
              text: questionText,
              ...(questionOptions.length > 0 ? { options: questionOptions } : {}),
              ...(meta.kind === "task" ? { task_id: meta.taskId, run_id: meta.runId || null } : {}),
            }),
          ];
        }
      });
      return {
        output: [{ type: "text" as const, text: "结论已记录。" }],
        control: { terminate: true },
      };
    },
  });

  /* ---------------------------------------------------------------- */
  /* Prompt Sections                                                   */
  /* ---------------------------------------------------------------- */

  const coreSection = section(
    "shiguang_core",
    async (input, context) => {
      const meta = await readMeta(
        { snapshot: input.read.snapshot.bind(input.read), conversationId: input.conversationId },
        context,
      );
      const [bot, { instructions, userDisplayName }] = await Promise.all([
        host.getBot(),
        host.getSystemMemory(meta.runId || meta.sessionId),
      ]);
      return buildCorePromptSection({
        bot,
        instructions,
        userDisplayName,
        session: {
          id: meta.sessionId,
          kind: meta.kind,
          title: meta.title,
          status: "running",
          source: meta.source,
        },
      });
    },
    { tag: false },
  );

  const contextSection = section(
    "shiguang_context",
    async (input, context) => {
      const meta = await readMeta(
        { snapshot: input.read.snapshot.bind(input.read), conversationId: input.conversationId },
        context,
      );
      const [{ memoryIndex,profile,profileVersion }, activeTasks, recentCompletedTasks, caps, live] = await Promise.all([
        host.getSystemMemory(meta.runId || meta.sessionId),
        host.getActiveTasks(meta.targetChannel),
        meta.kind === "channel_root"
          ? host.getUnacknowledgedCompletedTasks(meta.targetChannel, 8)
          : Promise.resolve([]),
        host.getCapabilitiesSummary(),
        input.read.snapshot(LiveDoc, input.conversationId, context),
      ]);
      const runInputs =
        host.readRunInputs && live?.run?.first !== undefined
          ? await host.readRunInputs(input.conversationId, live.run.first, undefined)
          : [];
      const formattedTriggers = formatTriggerLines(runInputs);
      return buildContextPromptSection({
        memoryIndex,profile,profileVersion,
        activeTasks,
        recentCompletedTasks,
        enabledSkills: caps.enabledSkills,
        mcpServerNames: caps.mcpServerNames,
        machineOnline: caps.machineOnline,
        session: {
          id: meta.sessionId,
          kind: meta.kind,
          title: meta.title,
          status: "running",
          source: meta.source,
        },
        triggerLines:
          formattedTriggers.length > 0 ? formattedTriggers : [`- 运行触发：${meta.triggerSource}`],
        now: host.now?.() ?? Date.now(),
        timezone: meta.timezone,
      });
    },
    { tag: false },
  );

  /* ---------------------------------------------------------------- */
  /* Machine and MCP HITL Approval Hook (ToolPark + ApprovalSignal) */
  /* ---------------------------------------------------------------- */

  const evaluateApprovalNeed = async (call: {
    name: string;
    arguments: JsonObject;
  }): Promise<{
    summary: string;
    riskLevel: RiskLevel;
    editableFields: EditableField[];
    payload: Record<string, unknown>;
  } | null> => {
    if (call.name === "mcp_call") {
      const serverId = typeof call.arguments.server_id === "string" ? call.arguments.server_id : "";
      const toolName = typeof call.arguments.tool_name === "string" ? call.arguments.tool_name : "";
      const servers = await host.listMcpServersInfo();
      const server = servers.find((s) => s.id === serverId);
      if (!server || !server.requireApproval) return null;
      return {
        summary: `调用 MCP 工具 ${server.name}/${toolName}`,
        riskLevel: "high",
        editableFields: [
          {
            key: "arguments_json",
            label: "参数 JSON",
            type: "textarea",
            value:
              typeof call.arguments.arguments_json === "string"
                ? call.arguments.arguments_json
                : "{}",
          },
        ],
        payload: {
          server_id: serverId,
          server_name: server.name,
          tool_name: toolName,
          arguments_json: call.arguments.arguments_json ?? "{}",
        },
      };
    }

    return null;
  };

  const toolHooks = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const sessionMeta = await readMeta(api, context);
      if (
        sessionMeta.source === "memory_import" &&
        !MEMORY_IMPORT_TOOL_NAMES.includes(call.name as (typeof MEMORY_IMPORT_TOOL_NAMES)[number])
      ) {
        return { block: "导入整理任务仅允许记忆读取、列举、受限写入和结果回报" };
      }
      const machineGate = async () => {
        const args = call.arguments as JsonObject;
        const meta = await readMeta(api, context);
        if (call.name === "machine_browser") {
          return taskBrowser(await host.machineNodes(), meta.homeId, args,meta.machineRole).approval;
        }
        const method = call.name === "machine_exec" ? "exec" : "write";
        const node = taskMachine(
          await host.machineNodes(),
          meta.homeId,
          typeof args.node_id === "string" ? args.node_id : undefined,
          method,meta.machineRole,
        );
        // A parked operation must still wait for its decision if the trust setting changes.
        const risk = machineApproval(
          node,
          method,
          String(method === "exec" ? args.command : args.path),
        );
        if (!risk) return null;
        return { ...risk, payload: { ...risk.payload, cwd: args.cwd ?? "." } };
      };
      const isMachine =
        call.name === "machine_exec" ||
        call.name === "machine_write" ||
        call.name === "machine_browser";
      let gate: Awaited<ReturnType<typeof evaluateApprovalNeed>>;
      if (isMachine) {
        // Resuming a rejection or expiry does not require the device to be online.
        type SavedGate = Awaited<ReturnType<typeof machineGate>>;
        const saved = await api.memo<SavedGate>("machineGate", context);
        if (saved !== undefined) gate = saved;
        else {
          let decision: SavedGate;
          try {
            decision = await machineGate();
          } catch (error) {
            return { block: error instanceof Error ? error.message : "设备不可用" };
          }
          gate = await api.memo("machineGate", decision, context);
        }
      } else {
        gate = await evaluateApprovalNeed({
          name: call.name,
          arguments: call.arguments as unknown as JsonObject,
        });
      }
      const gatedNodeId =
        gate && typeof gate.payload.node_id === "string" ? gate.payload.node_id : undefined;
      if (isMachine && gatedNodeId && gatedNodeId !== sessionMeta.homeId) {
        return { block: "审批目标设备与任务绑定设备不一致" };
      }
      if (!gate) return undefined;

      const approvalId = await api.memo("approvalId", newId("approval"), context);
      const expiresAt = await api.memo("expiresAt", api.now() + 48 * 60 * 60 * 1000, context);
      const state = await api.readSignal(ApprovalSignal, approvalId, context);
      const meta = await readMeta(api, context);

      if (state === undefined) {
        const inserted = await host.createApprovalIfAbsent({
          id: approvalId,
          sessionId: meta.sessionId,
          taskId: meta.kind === "task" ? meta.taskId : null,
          runId: meta.runId || null,
          toolTaskId: Number(api.taskId),
          toolName: call.name,
          toolCallId: call.id,
          authorizedMachineId: meta.kind === "task" ? meta.homeId : null,
          actionSummary: gate.summary,
          riskLevel: gate.riskLevel,
          params: gate.payload,
          editableFields: gate.editableFields,
          expiresAt,
        });
        if (inserted) {
          if (meta.kind === "task") {
            await host.updateRunStatus(meta.runId, "waiting", api.now());
            await host.syncTaskParts(meta.taskId);
          }
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const { inputs } = await readActiveRunInputs(api, live?.run?.first, undefined, context);
          const { lineage } = resolveLineageFromInputs(meta, inputs, false);
          const approvalPart: MessagePart = {
            type: "approval_request",
            approval_id: approvalId,
            task_id: meta.kind === "task" ? meta.taskId : null,
            run_id: meta.runId || null,
            tool_name: call.name,
            action_summary: gate.summary,
            risk_level: gate.riskLevel,
            status: "pending",
            expires_at: new Date(expiresAt).toISOString(),
            payload: gate.payload,
            editable_fields: gate.editableFields,
          };
          if (meta.kind === "task") {
            const targetChat = `chat:${meta.targetChannel}`;
            await Promise.all([
              host.postOutboxMessage({
                channel: `task:${meta.taskId}`,
                sourceChannel: meta.targetChannel,
                parts: [approvalPart],
                notified: false,
                isFinal: false,
                lineage,
                runAnswerId: `approval:${approvalId}`,
              }),
              host.postOutboxMessage({
                channel: targetChat,
                sourceChannel: meta.targetChannel,
                parts: [approvalPart],
                notified: true,
                isFinal: false,
                lineage: { ...lineage, source_channel: meta.targetChannel },
                runAnswerId: `approval:${approvalId}:chat`,
              }),
            ]);
          } else {
            await host.postOutboxMessage({
              channel: meta.channel,
              sourceChannel: lineage.source_channel,
              parts: [approvalPart],
              notified: true,
              isFinal: false,
              lineage,
              runAnswerId: `approval:${approvalId}`,
            });
          }
        }
        return {
          sleep: {
            signals: [ApprovalSignal.key(approvalId)],
            until: expiresAt,
          },
        };
      }

      const decision =
        state.kind === "expired" ? "expired" : state.value.approved ? "approved" : "rejected";
      const edits = state.kind !== "expired" && state.value.edited_params_json;
      const approval = await host.finalizeApproval(
        approvalId,
        decision,
        api.now(),
        edits ? JSON.parse(edits) : undefined,
      );
      if (meta.kind === "task") {
        await host.updateRunStatus(meta.runId, "running", api.now());
        await host.syncTaskParts(meta.taskId);
      }
      if (decision === "expired" || approval?.status === "expired") {
        return { block: "审批已超过 48 小时有效期，未执行高风险操作。" };
      }
      // A signal alone cannot override a concurrent cancellation or expiry.
      if (decision !== "approved" || approval?.status !== "approved") {
        return { block: `用户已拒绝此次操作（${call.name}），未执行。` };
      }
      if (!isMachine && approval.edited_params_json) {
        const edited = JSON.parse(approval.edited_params_json) as Record<string, string>;
        return { arguments: { ...call.arguments, ...edited } as JsonObject };
      }
      return undefined;
    },
  });

  const compactionHooks = hook(CompactionTask, {
    beforeCompact: async ({ messages, instructions }) => {
      let summary;
      try {
        summary = await host.guard.text(
          "compaction",
          "请为下一页对话写一份简洁的中文交接摘要。保留用户目标、约束、关键事实、已作决定、已完成操作及审批结果、未完成事项、相关记忆与每个交付的 (artifact_id, version) 引用。",
          JSON.stringify({ instructions, messages: messages.filter((m) => m.role !== "system") }),
          2048,
        );
      } catch {
        return { kind: "decline" };
      }
      if (!summary) return { kind: "decline" };
      return { kind: "summary", summary: `${summary}\n长期记忆索引：${MEMORY_INDEX_PATH}` };
    },
  });

  const generationHooks = hook(GenerationTask, {
    beforeProviderRequest: async ({ payload }, api, context) => {
      let meta;
      try {
        meta = await readMeta(api, context);
        await host.guard.check(meta.kind === "channel_root");
      } catch (error) {
        return rejectPayload(error);
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
      const maxOutputTokens = COST_BUDGETS[meta.profileCostTier].maxOutputTokens;
      let record = payload as Record<string, unknown>;
      if (typeof meta.importPath === "string") {
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const { inputs } = await readActiveRunInputs(api, live?.run?.first, undefined, context);
        const importing = inputs.some((item) => item.trigger_source === "memory_import");
        if (importing && !Array.isArray(record.messages)) {
          return {
            payload: {
              ...record,
              importPath: meta.importPath,
              image: Boolean(meta.importImageKey),
            },
          };
        }
        if (
          importing &&
          typeof meta.importImageKey === "string" &&
          Array.isArray(record.messages)
        ) {
          try {
            const image = await host.readImportImage(meta.importImageKey);
            record = attachImportImage(record, record.messages, image);
          } catch (error) {
            return rejectPayload(error);
          }
        }
      }
      if (typeof record.max_tokens === "number" && record.max_tokens > maxOutputTokens) {
        return { payload: { ...record, max_tokens: maxOutputTokens } };
      }
      return record === payload ? undefined : { payload: record };
    },
    afterResponse: async (message, api, context) => {
      const meta = await readMeta(api, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const run = live?.run;
      await host.guard.observe(message, {
        id: `run_${Number(api.conversationId)}_${Number(run?.first ?? api.taskId)}`,
        sessionId: meta.sessionId,
        source: meta.triggerSource,
        request: `${Number(api.taskId)}:${live?.generation?.attempt ?? 1}`,
        provider: message.provider,
        model: message.model,
      });
    },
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
    name: "shiguang",
    tools: [
      momentSearch,
      memoryList,
      memoryRead,
      memoryWrite,
      memoryDelete,
      taskStartTool,
      taskListTool,
      taskGetTool,
      taskUpdateTool,
      taskCancelTool,
      scheduleListTool,
      scheduleGetTool,
      scheduleCreateTool,
      scheduleUpdateTool,
      scheduleRemoveTool,
      webSearchTool,
      webFetchTool,
      publishArtifactTool,
      listArtifactsTool,
      readArtifactTool,
      deviceListTool,
      machineListTool,
      machineReadTool,
      machineWriteTool,
      machineExecTool,
      machineBrowserTool,
      mcpListToolsTool,
      mcpCallToolDef,
      sendMessageTool,
      reportResultTool,
    ],
    sections: [coreSection, contextSection],
    hooks: [toolHooks, generationHooks, compactionHooks],
  });
};

export const ALL_SHIGUANG_TOOL_NAMES = [
  "moment_search",
  "memory_list",
  "memory_read",
  "memory_write",
  "memory_delete",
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
  "web_search",
  "web_fetch",
  "publish_artifact",
  "list_artifacts",
  "read_artifact",
  ...MACHINE_TOOL_NAMES,
  "mcp_list_tools",
  "mcp_call",
  "send_message",
  "report_result",
] as const;

const MACHINE_TOOL_SET = new Set<string>(MACHINE_TOOL_NAMES);

export const toolsForSet = (
  toolSet: ToolSet,
  allTools: readonly ToolRegistration[],
  options?: { machineOnline?: boolean; allowedTools?: readonly string[] },
): ToolRegistration[] => {
  const allowed = new Set(TOOL_SETS[toolSet]);
  const restricted = options?.allowedTools ? new Set(options.allowedTools) : null;
  return allTools.filter(
    (tool) =>
      allowed.has(tool.name) &&
      (restricted === null || restricted.has(tool.name)) &&
      (options?.machineOnline !== false || !MACHINE_TOOL_SET.has(tool.name)),
  );
};
