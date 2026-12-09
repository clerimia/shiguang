import { DurableObject } from "cloudflare:workers";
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
  CostTier,
  CreateAtomRequest,
  CreateTaskRequest,
  DailyBriefing,
  DiaryListResponse,
  DiaryUpdateRequest,
  InspectorOverview,
  MemoryFile,
  MemorySaveRequest,
  MemoryTree,
  MessageLineage,
  ModelTier,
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
  TaskStatus,
  TriggerType,
  UpdateAtomRequest,
  WsFrame,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import type { DreamingInput, DreamingResult } from "../agent/dreaming";
import { generateCompanionDiary, generateDailyBriefing } from "../agent/daily";
import { reflectDreaming } from "../agent/dreaming";
import { createLlm } from "../agent/llm";
import { COST_BUDGETS, modelNameFor, profileFor } from "../agent/profile";
import { runAgent } from "../agent/runner";
import type {
  AgentEvent,
  AgentMessage,
  AgentPort,
  ApprovalRecord,
  DeliveryTarget,
  RoutineDraft,
  ToolCall,
} from "../agent/types";
import type { Env } from "../env";
import { nextRunAt } from "../lib/cron";
import { ApiError, conflict } from "../lib/errors";
import { safeMemoryPath, truncate } from "../lib/text";
import { nextDailyAt, localDateKey } from "../lib/time";
import { sendEmail } from "../services/email";
import { fetchPageText, searchWeb } from "../services/web";
import { migrate, isFtsVirtual, seedDatabase } from "./schema";
import {
  countPendingApprovals,
  createApproval,
  expireApprovals,
  getApprovalRow,
  listPendingApprovals,
  resolveApprovalRow,
} from "./repos/approvals";
import {
  corridorAtomsSince,
  createAtom,
  createReply,
  deleteAtom,
  getHandoffBundle,
  getThread,
  listAtoms,
  markHandedOff,
  updateAtom,
} from "./repos/corridor";
import {
  getDiary,
  listBriefings as listBriefingRows,
  listDiaries as listDiaryRows,
  updateDiary,
  upsertBriefing,
  upsertDiary,
} from "./repos/daily";
import {
  countPendingEvents,
  dropPendingEvents,
  enqueueEvent,
  listRecentEvents,
  markEventsDone,
  markEventsFailed,
  nextPendingEventAt,
  resetStuckEvents,
  takePendingEvents,
} from "./repos/inbox";
import {
  deleteMemoryFile,
  getMemoryFile,
  getMemoryRow,
  getMemoryTree,
  INSTRUCTIONS_PATH,
  listMemoryFiles,
  MEMORY_INDEX_PATH,
  memoryRevisionsForRun,
  recordMemoryReference,
  saveMemoryFileByUser,
  writeMemoryFileByAgent,
} from "./repos/memory";
import {
  appendOutboxMessage,
  countPendingOutbox,
  listOutbox,
  listRecentOutbox,
  listTimeline,
  markOutboxSent,
  updateApprovalPart,
} from "./repos/outbox";
import {
  createFollowUpTimer,
  createRoutine,
  deleteRoutine,
  dueTimers,
  earliestRunAt,
  listActiveTimers,
  listRoutines,
  markRoutineEnded,
  markRoutineScheduled,
  markTimerDone,
  nextRoutineRunAt,
  nextTimerAt,
  routinesDue,
  updateRoutine,
} from "./repos/routines";
import {
  appendMessage,
  appendUserMessage,
  countActiveTasks,
  createSession,
  getRecentMessages,
  getSession,
  getSteps,
  getTask,
  latestDreamingRunIds,
  listRunTraces,
  listRoutineRuns,
  listTasks,
  listUserMessages,
  markTaskSeen,
  recordConclusion,
  recordRunTrace,
  recordStep,
  setSessionWorkflow,
  startTurn,
  statusSummary,
  taskConclusionsSince,
  turnInput,
  updateSessionStatus,
  type StoredAssistantContent,
  type StoredToolContent,
  type StoredUserContent,
} from "./repos/sessions";
import {
  deleteSetting,
  getCompanion,
  getSetting,
  getSettingNumber,
  setSetting,
  updateCompanion,
} from "./repos/settings";

const IMAGE_KEY_PATTERN = /^media\/[A-Za-z0-9._-]+$/;

const TRIGGER_BY_EVENT: Record<string, { type: TriggerType; source: string }> = {
  "chat.message": { type: "user_message", source: "chat" },
  handoff: { type: "corridor_handoff", source: "handoff" },
  "task.start": { type: "background_task", source: "agent_delegation" },
  "task.reply": { type: "user_message", source: "task_reply" },
  "routine.run": { type: "routine_schedule", source: "routine" },
  "timer.followup": { type: "follow_up_timer", source: "timer" },
  "routine.setup": { type: "user_message", source: "routine_setup" },
};

const parsePayload = (json: string): Record<string, unknown> => {
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const parseStored = <T>(json: string, fallback: T): T => {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
};

const cronForTime = (time: string): string => {
  const [hour = "0", minute = "0"] = time.split(":");
  return `${Number(minute)} ${Number(hour)} * * *`;
};

const scheduleLabel = (times: string[], crons: string[]): string =>
  times.length > 0 ? `每天 ${times.join("、")}` : (crons[0] ?? "未指定");

export class UserHub extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private ftsVirtual = false;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      migrate(this.sql);
      seedDatabase(this.sql, now);
      this.ftsVirtual = isFtsVirtual(this.sql);
      resetStuckEvents(this.sql, now - 5 * 60_000, now);
      if (getSetting(this.sql, "next_dreaming_at") === null) {
        setSetting(this.sql, "next_dreaming_at", this.nextBriefingAt(now), now);
      }
      await this.scheduleNextAlarm();
    });
  }

  private get timezone(): string {
    return this.env.TIMEZONE?.trim() || "Asia/Shanghai";
  }

  private get useWorkflows(): boolean {
    return this.env.USE_WORKFLOWS !== "false";
  }

  private nextBriefingAt(from: number): number {
    const [hour = "3", minute = "0"] = getCompanion(this.sql).briefing_time.split(":");
    return nextDailyAt(Number(hour), Number(minute), this.timezone, from);
  }

  /* ---------------------------------------------------------------- */
  /* Bootstrap & companion                                            */
  /* ---------------------------------------------------------------- */

  async bootstrap(): Promise<Bootstrap> {
    await this.ready;
    const companion = getCompanion(this.sql);
    return {
      companion,
      needs_onboarding: companion.name.trim().length === 0,
      server_time: toIso(Date.now())!,
    };
  }

  async readCompanion(): Promise<Companion> {
    await this.ready;
    return getCompanion(this.sql);
  }

  async saveCompanion(update: CompanionUpdate): Promise<Companion> {
    await this.ready;
    const companion = updateCompanion(this.sql, update, Date.now());
    if (update.briefing_time !== undefined) {
      setSetting(this.sql, "next_dreaming_at", this.nextBriefingAt(Date.now()), Date.now());
    }
    return companion;
  }

  /* ---------------------------------------------------------------- */
  /* Execution profile settings                                       */
  /* ---------------------------------------------------------------- */

  async readProfileSettings(): Promise<ProfileSettingsResponse> {
    await this.ready;
    const modelTier = getSetting(this.sql, "profile_model_tier");
    const costTier = getSetting(this.sql, "profile_cost_tier");
    return {
      model_tier: (modelTier as ModelTier | null) ?? null,
      cost_tier: (costTier as CostTier | null) ?? null,
    };
  }

  async saveProfileSettings(update: ProfileSettings): Promise<ProfileSettingsResponse> {
    await this.ready;
    const now = Date.now();
    if (update.model_tier !== undefined) {
      if (update.model_tier === null) {
        deleteSetting(this.sql, "profile_model_tier");
      } else {
        setSetting(this.sql, "profile_model_tier", update.model_tier, now);
      }
    }
    if (update.cost_tier !== undefined) {
      if (update.cost_tier === null) {
        deleteSetting(this.sql, "profile_cost_tier");
      } else {
        setSetting(this.sql, "profile_cost_tier", update.cost_tier, now);
      }
    }
    return this.readProfileSettings();
  }

  /* ---------------------------------------------------------------- */
  /* Daily briefings & companion diaries                              */
  /* ---------------------------------------------------------------- */

  async listBriefings(): Promise<BriefingListResponse> {
    await this.ready;
    const companion = getCompanion(this.sql);
    const preference = getSetting(this.sql, "briefing_preference") ?? "";
    const items = listBriefingRows(this.sql, 14);
    return {
      briefing_time: companion.briefing_time,
      preference,
      items,
    };
  }

  async updateBriefingPreference(preference: string): Promise<{ preference: string }> {
    await this.ready;
    setSetting(this.sql, "briefing_preference", preference, Date.now());
    return { preference };
  }

  async generateBriefing(date?: string): Promise<{ briefing: DailyBriefing }> {
    await this.ready;
    const now = Date.now();
    const targetDate = date ?? localDateKey(this.timezone, now);
    const companion = getCompanion(this.sql);
    const preference = getSetting(this.sql, "briefing_preference") ?? "";
    const recentAtoms = listAtoms(this.sql, { limit: 25, ftsVirtual: this.ftsVirtual }).items;
    const tasks = listTasks(this.sql);
    const routines = listRoutines(this.sql);
    const memoryIndex = getMemoryFile(this.sql, MEMORY_INDEX_PATH)?.content_md ?? "";
    const llm = createLlm(this.env);
    const generated = await generateDailyBriefing(llm, {
      date: targetDate,
      companionName: companion.name.trim() || "拾光",
      focusAreas: companion.focus_areas,
      preference,
      recentAtoms,
      tasks,
      routines,
      memoryIndex,
    });
    const briefing = upsertBriefing(this.sql, generated, now);
    return { briefing };
  }

  async listDiaries(): Promise<DiaryListResponse> {
    await this.ready;
    return { items: listDiaryRows(this.sql, 30) };
  }

  async readDiary(date: string): Promise<CompanionDiary | null> {
    await this.ready;
    return getDiary(this.sql, date);
  }

  async generateDiary(date?: string): Promise<{ diary: CompanionDiary }> {
    await this.ready;
    const now = Date.now();
    const targetDate = date ?? localDateKey(this.timezone, now);
    const companion = getCompanion(this.sql);
    const recentAtoms = listAtoms(this.sql, { limit: 30, ftsVirtual: this.ftsVirtual }).items;
    const chatUserMessages = listUserMessages(this.sql, "main", null, 30);
    const chatOutboxMessages = listTimeline(this.sql, null, 30);
    const tasks = listTasks(this.sql);
    const memoryIndex = getMemoryFile(this.sql, MEMORY_INDEX_PATH)?.content_md ?? "";
    const llm = createLlm(this.env);
    const generated = await generateCompanionDiary(llm, {
      date: targetDate,
      companionName: companion.name.trim() || "拾光",
      recentAtoms,
      chatUserMessages,
      chatOutboxMessages,
      tasks,
      memoryIndex,
    });
    const diary = upsertDiary(this.sql, generated, now);
    return { diary };
  }

  async saveDiary(date: string, patch: DiaryUpdateRequest): Promise<CompanionDiary | null> {
    await this.ready;
    return updateDiary(this.sql, date, patch, Date.now());
  }

  /* ---------------------------------------------------------------- */
  /* Time corridor — sync writes only, never wakes the agent           */
  /* ---------------------------------------------------------------- */

  async listCorridorAtoms(input: {
    q?: string;
    cursor?: string;
    limit?: number;
  }): Promise<CorridorListResponse> {
    await this.ready;
    return listAtoms(this.sql, { ...input, ftsVirtual: this.ftsVirtual });
  }

  async createCorridorAtom(input: CreateAtomRequest): Promise<CorridorAtom> {
    await this.ready;
    this.assertImageKey(input.image_r2_key);
    const content = input.content?.trim() ?? "";
    if (!content && !input.image_r2_key) throw new ApiError(400, "EMPTY_ATOM", "内容不能为空");
    return createAtom(
      this.sql,
      { content, ...(input.image_r2_key ? { imageR2Key: input.image_r2_key } : {}) },
      Date.now(),
    );
  }

  async updateCorridorAtom(id: string, input: UpdateAtomRequest): Promise<CorridorAtom | null> {
    await this.ready;
    const atom = updateAtom(this.sql, id, input.content.trim(), Date.now());
    if (!atom) throw new ApiError(404, "NOT_FOUND", "记录不存在或已删除");
    return atom;
  }

  async deleteCorridorAtom(id: string): Promise<boolean> {
    await this.ready;
    return deleteAtom(this.sql, id, Date.now());
  }

  async readThread(rootId: string): Promise<CorridorThread | null> {
    await this.ready;
    return getThread(this.sql, rootId);
  }

  async createThreadReply(rootId: string, input: CreateAtomRequest): Promise<CorridorAtom> {
    await this.ready;
    this.assertImageKey(input.image_r2_key);
    const content = input.content?.trim() ?? "";
    if (!content && !input.image_r2_key) throw new ApiError(400, "EMPTY_REPLY", "内容不能为空");
    const reply = createReply(
      this.sql,
      rootId,
      { content, ...(input.image_r2_key ? { imageR2Key: input.image_r2_key } : {}) },
      Date.now(),
    );
    if (!reply) throw new ApiError(404, "NOT_FOUND", "线索不存在");
    return reply;
  }

  private assertImageKey(key: string | undefined): void {
    if (key && !IMAGE_KEY_PATTERN.test(key)) {
      throw new ApiError(400, "BAD_IMAGE_KEY", "图片引用不合法");
    }
  }

  /* ---------------------------------------------------------------- */
  /* Main chat & approvals                                            */
  /* ---------------------------------------------------------------- */

  async getChatHistory(input: { cursor?: string; limit?: number }): Promise<ChatHistoryResponse> {
    await this.ready;
    const before = input.cursor ? Date.parse(input.cursor) : null;
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
    const messages = listTimeline(this.sql, before, limit);
    const userMessages = listUserMessages(this.sql, "main", before, limit);
    const stamps = [...messages, ...userMessages].map((item) => Date.parse(item.created_at));
    const nextCursor =
      (messages.length === limit || userMessages.length === limit) && stamps.length > 0
        ? toIso(Math.min(...stamps))
        : null;
    return { messages, user_messages: userMessages, next_cursor: nextCursor };
  }

  async sendChat(input: ChatSendRequest): Promise<AcceptedResponse> {
    await this.ready;
    const text = input.text?.trim() ?? "";
    const handoffIds = input.handoff_root_ids ?? [];
    if (!text && handoffIds.length === 0) {
      throw new ApiError(400, "EMPTY_MESSAGE", "消息不能为空");
    }
    const now = Date.now();
    const handoff = handoffIds.length > 0 ? getHandoffBundle(this.sql, handoffIds) : [];
    const turnId = newId("turn");
    const queued = enqueueEvent(
      this.sql,
      {
        idempotencyKey: `chat:${input.client_event_id ?? newId("client")}`,
        targetSessionId: "main",
        eventType: handoffIds.length > 0 ? "handoff" : "chat.message",
        payload: { text, handoff_root_ids: handoffIds, handoff, turn_id: turnId },
      },
      now,
    );
    if (!queued.inserted) {
      return { accepted: true, event_id: queued.id, session_id: "main" };
    }
    const display = text || `想和你聊聊这 ${handoffIds.length} 条回廊记录。`;
    const message = appendUserMessage(this.sql, "main", display, turnId, now);
    startTurn(this.sql, "main", turnId, message.id, now);
    if (handoffIds.length > 0) markHandedOff(this.sql, handoffIds, now);
    this.kick("main");
    await this.scheduleNextAlarm();
    return { accepted: true, event_id: queued.id, session_id: "main" };
  }

  async resolveApproval(
    approvalId: string,
    input: ApprovalResolveRequest,
  ): Promise<AcceptedResponse & { workflow_id: string | null }> {
    await this.ready;
    const approval = getApprovalRow(this.sql, approvalId);
    if (!approval) throw new ApiError(404, "NOT_FOUND", "审批不存在");
    if (approval.status !== "pending") {
      throw conflict("该审批已经处理或已过期");
    }
    const now = Date.now();
    if (approval.expires_at <= now) {
      resolveApprovalRow(this.sql, approvalId, "rejected", now);
      updateApprovalPart(this.sql, approvalId, "expired");
      throw conflict("审批已超过 48 小时有效期");
    }
    const status = input.decision === "approve" ? "approved" : "rejected";
    resolveApprovalRow(this.sql, approvalId, status, now);
    updateApprovalPart(this.sql, approvalId, status);
    const session = getSession(this.sql, approval.session_id);
    if (session && session.kind !== "main_chat" && session.status === "waiting_approval") {
      updateSessionStatus(this.sql, session.id, "running", now);
    }
    const queued = enqueueEvent(
      this.sql,
      {
        idempotencyKey: `approval:${approvalId}:${status}`,
        targetSessionId: approval.session_id,
        eventType: "approval.resolved",
        payload: {
          approval_id: approvalId,
          decision: status === "approved" ? "approve" : "reject",
          edited_params: input.edited_params ?? {},
        },
      },
      now,
    );
    this.kick(approval.session_id);
    await this.scheduleNextAlarm();
    return {
      accepted: true,
      event_id: queued.id,
      session_id: approval.session_id,
      workflow_id: approval.workflow_id,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Tasks                                                            */
  /* ---------------------------------------------------------------- */

  async listTaskItems(
    filter: { status?: TaskStatus; source?: Task["source"] } = {},
  ): Promise<Task[]> {
    await this.ready;
    return listTasks(this.sql, filter);
  }

  async createTask(input: CreateTaskRequest): Promise<Task> {
    await this.ready;
    const task = this.createTaskSession(input.title.trim(), input.prompt.trim(), "user_request");
    void this.spawnTask(task.id);
    await this.scheduleNextAlarm();
    return task;
  }

  async taskDetail(id: string): Promise<TaskDetail | null> {
    await this.ready;
    const task = getTask(this.sql, id);
    if (!task) return null;
    markTaskSeen(this.sql, id, Date.now());
    return {
      task,
      steps: getSteps(this.sql, id),
      messages: listOutbox(this.sql, `task:${id}`, null, 80),
      user_messages: listUserMessages(this.sql, id, null, 80),
    };
  }

  async replyToTask(id: string, input: TaskReplyRequest): Promise<AcceptedResponse> {
    await this.ready;
    const session = getSession(this.sql, id);
    if (!session || session.kind !== "task") {
      throw new ApiError(404, "NOT_FOUND", "任务不存在");
    }
    if (session.status === "cancelled") throw conflict("任务已中止，无法继续");
    const now = Date.now();
    const queued = enqueueEvent(
      this.sql,
      {
        idempotencyKey: `task-reply:${input.client_event_id ?? newId("client")}`,
        targetSessionId: id,
        eventType: "task.reply",
        payload: { text: input.text },
      },
      now,
    );
    if (!queued.inserted) {
      return { accepted: true, event_id: queued.id, session_id: id };
    }
    appendUserMessage(this.sql, id, input.text, session.turn_id, now);
    updateSessionStatus(this.sql, id, "running", now);
    this.syncTaskParts(id);
    this.kick(id);
    await this.scheduleNextAlarm();
    return { accepted: true, event_id: queued.id, session_id: id };
  }

  async cancelTask(id: string): Promise<boolean> {
    await this.ready;
    const session = getSession(this.sql, id);
    if (!session || session.kind !== "task") return false;
    if (session.status === "done" || session.status === "cancelled") return false;
    const now = Date.now();
    updateSessionStatus(this.sql, id, "cancelled", now);
    dropPendingEvents(this.sql, id, now);
    for (const approval of this.sql
      .exec<{ id: string }>(
        `SELECT id FROM approvals WHERE session_id = ? AND status = 'pending'`,
        id,
      )
      .toArray()) {
      resolveApprovalRow(this.sql, approval.id, "rejected", now);
      updateApprovalPart(this.sql, approval.id, "expired");
    }
    this.syncTaskParts(id);
    await this.scheduleNextAlarm();
    return true;
  }

  private createTaskSession(
    title: string,
    prompt: string,
    source: Task["source"],
    lineage?: { turnId: string | null; originMessageId: string | null },
  ): Task {
    const now = Date.now();
    const session = createSession(
      this.sql,
      {
        kind: "task",
        title,
        source,
        turnId: lineage?.turnId ?? null,
        originMessageId: lineage?.originMessageId ?? null,
        triggerType: source === "routine_schedule" ? "routine_schedule" : "background_task",
        triggerSource: source,
      },
      now,
    );
    appendUserMessage(this.sql, session.id, prompt, session.turn_id, now);
    this.postMessage({
      channel: "chat",
      parts: [
        {
          type: "task_status",
          task_id: session.id,
          title,
          status: "running",
          summary: `${source === "agent_delegation" ? "由助手拆解" : "手动创建"} · ${truncate(prompt, 60)}`,
        },
      ],
      notified: true,
      isFinal: true,
      lineage: {
        turn_id: lineage?.turnId ?? newId("turn"),
        trigger_type: "background_task",
        trigger_source: source,
        origin_message_id: lineage?.originMessageId ?? null,
        is_final: true,
      },
    });
    enqueueEvent(
      this.sql,
      {
        idempotencyKey: `task:${session.id}:start`,
        targetSessionId: session.id,
        eventType: "task.start",
        payload: { title, prompt },
      },
      now,
    );
    return getTask(this.sql, session.id)!;
  }

  private async spawnTask(taskId: string): Promise<void> {
    await this.ready;
    const session = getSession(this.sql, taskId);
    if (!session || session.status === "cancelled") return;
    if (this.useWorkflows && this.env.TASK_WORKFLOW) {
      try {
        const instance = await this.env.TASK_WORKFLOW.create({
          id: taskId,
          params: { sessionId: taskId },
        });
        setSessionWorkflow(this.sql, taskId, instance.id ?? taskId, Date.now());
        return;
      } catch (error) {
        console.error("[shiguang] workflow dispatch failed, falling back inline", error);
      }
    }
    this.kick(taskId);
  }

  async runSessionNow(sessionId: string): Promise<void> {
    await this.ready;
    await this.drainSession(sessionId);
  }

  /* ---------------------------------------------------------------- */
  /* Routines                                                         */
  /* ---------------------------------------------------------------- */

  async listRoutineItems(): Promise<Routine[]> {
    await this.ready;
    return listRoutines(this.sql);
  }

  async routineDetail(id: string): Promise<RoutineDetail | null> {
    await this.ready;
    const routine = listRoutines(this.sql).find((item) => item.id === id);
    if (!routine) return null;
    const runs = listRoutineRuns(this.sql, id).map((task) => ({
      task_id: task.id,
      title: task.title,
      status: task.status,
      summary: task.conclusion?.summary ?? statusSummary(task.status),
      has_unseen_result: task.has_unseen_result,
      started_at: task.created_at,
    }));
    return { routine, runs };
  }

  async createRoutineItem(input: RoutineCreateRequest): Promise<Routine> {
    await this.ready;
    const now = Date.now();
    const routine = createRoutine(
      this.sql,
      {
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        crons: [input.cron_expr.trim()],
        times: [],
        timezone: this.timezone,
      },
      now,
    );
    await this.scheduleNextAlarm();
    return routine;
  }

  async updateRoutineItem(id: string, input: RoutineUpdateRequest): Promise<Routine | null> {
    await this.ready;
    const routine = updateRoutine(
      this.sql,
      id,
      {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.cron_expr !== undefined ? { crons: [input.cron_expr], times: [] } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
      Date.now(),
    );
    await this.scheduleNextAlarm();
    return routine;
  }

  async deleteRoutineItem(id: string): Promise<boolean> {
    await this.ready;
    const deleted = deleteRoutine(this.sql, id, Date.now());
    await this.scheduleNextAlarm();
    return deleted;
  }

  /* ---------------------------------------------------------------- */
  /* Routine setup session                                            */
  /* ---------------------------------------------------------------- */

  async startRoutineSetup(request: string): Promise<RoutineSetupSession> {
    await this.ready;
    const now = Date.now();
    const session = createSession(
      this.sql,
      {
        kind: "routine_setup",
        title: "安排周期任务",
        triggerType: "user_message",
        triggerSource: "routine_setup",
      },
      now,
    );
    const turnId = newId("turn");
    const message = appendUserMessage(this.sql, session.id, request, turnId, now);
    startTurn(this.sql, session.id, turnId, message.id, now);
    enqueueEvent(
      this.sql,
      {
        idempotencyKey: `routine-setup:${session.id}:start`,
        targetSessionId: session.id,
        eventType: "routine.setup",
        payload: { text: request, turn_id: turnId },
      },
      now,
    );
    this.kick(session.id);
    await this.scheduleNextAlarm();
    return {
      id: session.id,
      title: session.title,
      status: session.status,
      created_at: toIso(session.created_at)!,
    };
  }

  async routineSetupDetail(id: string): Promise<{
    session: RoutineSetupSession;
    messages: OutboxMessage[];
    user_messages: ReturnType<typeof listUserMessages>;
  } | null> {
    await this.ready;
    const session = getSession(this.sql, id);
    if (!session || session.kind !== "routine_setup") return null;
    return {
      session: {
        id: session.id,
        title: session.title,
        status: session.status,
        created_at: toIso(session.created_at)!,
      },
      messages: listOutbox(this.sql, `setup:${id}`, null, 80),
      user_messages: listUserMessages(this.sql, id, null, 80),
    };
  }

  async replyRoutineSetup(id: string, text: string): Promise<AcceptedResponse> {
    await this.ready;
    const session = getSession(this.sql, id);
    if (!session || session.kind !== "routine_setup") {
      throw new ApiError(404, "NOT_FOUND", "会话不存在");
    }
    const now = Date.now();
    const queued = enqueueEvent(
      this.sql,
      {
        idempotencyKey: `routine-setup:${id}:${newId("client")}`,
        targetSessionId: id,
        eventType: "routine.setup",
        payload: { text },
      },
      now,
    );
    if (!queued.inserted) {
      return { accepted: true, event_id: queued.id, session_id: id };
    }
    appendUserMessage(this.sql, id, text, session.turn_id, now);
    this.kick(id);
    await this.scheduleNextAlarm();
    return { accepted: true, event_id: queued.id, session_id: id };
  }

  /* ---------------------------------------------------------------- */
  /* Memory                                                           */
  /* ---------------------------------------------------------------- */

  async memoryTree(): Promise<MemoryTree> {
    await this.ready;
    return getMemoryTree(this.sql);
  }

  async memoryFile(path: string): Promise<MemoryFile | null> {
    await this.ready;
    const safePath = safeMemoryPath(path);
    return getMemoryFile(this.sql, safePath);
  }

  async saveMemory(
    input: MemorySaveRequest,
  ): Promise<{ ok: true; file: MemoryFile } | { ok: false; conflict: MemoryFile }> {
    await this.ready;
    const path = safeMemoryPath(input.path);
    const result = saveMemoryFileByUser(
      this.sql,
      { path, contentMd: input.content_md, expectedVersion: input.expected_version },
      Date.now(),
    );
    return "conflict" in result
      ? { ok: false, conflict: result.conflict }
      : { ok: true, file: result.file };
  }

  async removeMemory(path: string): Promise<boolean> {
    await this.ready;
    const safePath = safeMemoryPath(path);
    if (safePath === MEMORY_INDEX_PATH || safePath === INSTRUCTIONS_PATH) {
      throw new ApiError(400, "PROTECTED_FILE", "核心记忆文件不能删除，可以编辑");
    }
    return deleteMemoryFile(this.sql, safePath, "user", null, Date.now()).status === "deleted";
  }

  /* ---------------------------------------------------------------- */
  /* Inspector & Dreaming                                             */
  /* ---------------------------------------------------------------- */

  async inspectorOverview(limit = 20): Promise<InspectorOverview> {
    await this.ready;
    const runIds = latestDreamingRunIds(this.sql, 5);
    const latestDiffs = runIds.map((runId) => {
      const created = this.sql
        .exec<{ created_at: number }>(
          `SELECT MAX(created_at) AS created_at FROM memory_revisions WHERE source_run_id = ?`,
          runId,
        )
        .toArray()[0]?.created_at;
      return {
        run_id: runId,
        created_at: toIso(created ?? Date.now())!,
        files: memoryRevisionsForRun(this.sql, runId),
      };
    });
    return {
      inbox_recent: listRecentEvents(this.sql, limit),
      active_timers: listActiveTimers(this.sql, limit),
      outbox_recent: listRecentOutbox(this.sql, limit),
      pending_approvals: listPendingApprovals(this.sql, limit).map((row) => ({
        id: row.id,
        session_id: row.session_id,
        session_kind:
          row.session_kind as InspectorOverview["pending_approvals"][number]["session_kind"],
        tool_name: row.tool_name,
        status: row.status,
        expires_at: toIso(row.expires_at)!,
        created_at: toIso(row.created_at)!,
      })),
      run_traces: listRunTraces(this.sql, limit),
      latest_dreaming_diffs: latestDiffs,
      stats: {
        pending_events: countPendingEvents(this.sql),
        pending_outbox: countPendingOutbox(this.sql),
        pending_approvals: countPendingApprovals(this.sql),
        active_tasks: countActiveTasks(this.sql),
        memory_files: listMemoryFiles(this.sql).length,
      },
    };
  }

  async triggerDreaming(): Promise<{ accepted: true; workflow_id: string | null }> {
    await this.ready;
    const { workflowId } = await this.startDreaming();
    return { accepted: true, workflow_id: workflowId };
  }

  private async startDreaming(): Promise<{ sessionId: string; workflowId: string | null }> {
    const now = Date.now();
    const sessionId = newId("dreaming");
    createSession(
      this.sql,
      {
        id: sessionId,
        kind: "dreaming",
        title: "Dreaming 记忆整理",
        triggerType: "dreaming",
        triggerSource: "scheduler",
      },
      now,
    );
    if (this.useWorkflows && this.env.DREAMING_WORKFLOW) {
      try {
        const instance = await this.env.DREAMING_WORKFLOW.create({
          id: sessionId,
          params: { sessionId },
        });
        setSessionWorkflow(this.sql, sessionId, instance.id ?? sessionId, now);
        return { sessionId, workflowId: instance.id ?? sessionId };
      } catch (error) {
        console.error("[shiguang] dreaming workflow dispatch failed, falling back inline", error);
      }
    }
    enqueueEvent(
      this.sql,
      {
        idempotencyKey: `dreaming:${sessionId}`,
        targetSessionId: sessionId,
        eventType: "dreaming.trigger",
        payload: {},
      },
      now,
    );
    this.kick(sessionId);
    await this.scheduleNextAlarm();
    return { sessionId, workflowId: null };
  }

  async dreamingGather(sessionId: string): Promise<{
    sessionId: string;
    gatheredAt: number;
    input: DreamingInput;
  }> {
    await this.ready;
    const session = getSession(this.sql, sessionId);
    if (!session) throw new Error("Dreaming session 不存在");
    const now = Date.now();
    const watermark = getSettingNumber(this.sql, "dreaming_watermark", 0);
    const atoms = corridorAtomsSince(this.sql, watermark, 200);
    const conclusions = taskConclusionsSince(this.sql, watermark, 20);
    const memoryFiles = listMemoryFiles(this.sql)
      .filter((file) => !file.path.startsWith("instructions/"))
      .map((file) => getMemoryRow(this.sql, file.path))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .map((row) => ({
        path: row.path,
        title: row.title,
        content_md: row.content_md,
        version: row.version,
      }));
    return {
      sessionId,
      gatheredAt: now,
      input: {
        newAtoms: atoms,
        taskConclusions: conclusions.map((item) => `${item.title}：${item.text}`),
        memoryFiles,
        watermarkLabel: watermark > 0 ? toIso(watermark) : null,
        now,
      },
    };
  }

  async dreamingCommit(
    sessionId: string,
    result: DreamingResult,
    tokensUsed = 0,
  ): Promise<{ changed: number; conflicts: string[] }> {
    await this.ready;
    const now = Date.now();
    let changed = 0;
    const conflicts: string[] = [];
    for (const file of result.files) {
      const expected = result.base_versions[file.path];
      const existing = getMemoryRow(this.sql, file.path);
      if (existing && expected === undefined) {
        conflicts.push(file.path);
        continue;
      }
      const outcome = writeMemoryFileByAgent(
        this.sql,
        {
          path: file.path,
          content_md: file.content_md,
          ...(file.title ? { title: file.title } : {}),
          expected_version: expected ?? null,
        },
        "dreaming",
        sessionId,
        now,
      );
      if (outcome.status === "written") changed += 1;
      else if (outcome.status === "conflict") conflicts.push(file.path);
    }
    for (const path of result.deletes) {
      const expected = result.base_versions[path];
      if (expected === undefined) {
        conflicts.push(path);
        continue;
      }
      const outcome = deleteMemoryFile(this.sql, path, "dreaming", sessionId, now, expected);
      if (outcome.status === "deleted") changed += 1;
      else if (outcome.status === "conflict") conflicts.push(path);
    }
    if (conflicts.length > 0) {
      console.warn("[shiguang] dreaming skipped conflicting memory files", conflicts);
    }
    if (result.briefing) {
      const normalizedDate = /^\d{4}-\d{2}-\d{2}$/.test(result.briefing.date)
        ? result.briefing.date
        : localDateKey(this.timezone, now);
      upsertBriefing(
        this.sql,
        {
          date: normalizedDate,
          title: "早间简报",
          summary: result.briefing.highlights[0] ?? "",
          sections: [
            {
              tag: "今日要点",
              title: result.briefing.highlights[0] ?? "早间简报",
              items: result.briefing.highlights.map((item) => ({ title: item })),
              ...(result.briefing.pending_reminders[0]?.suggested_prompt
                ? { suggested_prompt: result.briefing.pending_reminders[0].suggested_prompt }
                : {}),
            },
          ],
          highlights: result.briefing.highlights,
          pending_reminders: result.briefing.pending_reminders,
        },
        now,
      );
      this.postMessage({
        channel: "chat",
        parts: [{ type: "briefing", ...result.briefing }],
        notified: true,
        isFinal: true,
        lineage: {
          turn_id: newId("turn"),
          trigger_type: "dreaming",
          trigger_source: "scheduler",
          origin_message_id: null,
          is_final: true,
        },
      });
    }
    setSetting(this.sql, "dreaming_watermark", now, now);
    const session = getSession(this.sql, sessionId);
    recordRunTrace(
      this.sql,
      {
        sessionId,
        triggerSource: "dreaming",
        batchedEventCount: 0,
        durationMs: session ? Math.max(0, now - session.created_at) : 0,
        tokensUsed,
        outcome: result.briefing ? "sent" : "silent",
        productionKind: "success",
      },
      now,
    );
    updateSessionStatus(this.sql, sessionId, "done", now);
    this.broadcast({
      type: "dreaming.completed",
      run_id: sessionId,
      changed_files_count: changed,
    });
    return { changed, conflicts };
  }

  private async runDreamingInline(sessionId: string): Promise<void> {
    try {
      const gathered = await this.dreamingGather(sessionId);
      const llm = createLlm(this.env);
      const result = await reflectDreaming(llm, gathered.input);
      await this.dreamingCommit(sessionId, result);
    } catch (error) {
      console.error("[shiguang] inline dreaming failed", error);
      updateSessionStatus(this.sql, sessionId, "failed", Date.now());
    }
  }

  /* ---------------------------------------------------------------- */
  /* Realtime                                                         */
  /* ---------------------------------------------------------------- */

  override async fetch(request: Request): Promise<Response> {
    await this.ready;
    const upgrade = request.headers.get("Upgrade");
    if (upgrade?.toLowerCase() !== "websocket") {
      return new Response("ShiGuang UserHub", { status: 200 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "ping" } satisfies WsFrame));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === "ping") ws.send(JSON.stringify({ type: "ping" } satisfies WsFrame));
    } catch {
      return;
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      return;
    }
  }

  private broadcast(frame: WsFrame): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const serialized = JSON.stringify(frame);
    for (const socket of sockets) {
      try {
        socket.send(serialized);
      } catch {
        continue;
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Scheduling                                                       */
  /* ---------------------------------------------------------------- */

  override async alarm(): Promise<void> {
    await this.ready;
    const now = Date.now();

    for (const approval of expireApprovals(this.sql, now)) {
      updateApprovalPart(this.sql, approval.id, "expired");
      const session = getSession(this.sql, approval.session_id);
      if (session && session.kind !== "main_chat" && session.status === "waiting_approval") {
        updateSessionStatus(this.sql, session.id, "failed", now);
        this.syncTaskParts(session.id);
      }
    }

    for (const timer of dueTimers(this.sql, now)) {
      const session = createSession(
        this.sql,
        {
          kind: "task",
          title: `跟进：${truncate(timer.note ?? "定时提醒", 40)}`,
          source: "follow_up_timer",
          turnId: newId("turn"),
          triggerType: "follow_up_timer",
          triggerSource: "timer",
        },
        now,
      );
      appendUserMessage(
        this.sql,
        session.id,
        `[跟进闹钟] ${timer.note ?? "到点了"}`,
        session.turn_id,
        now,
      );
      enqueueEvent(
        this.sql,
        {
          idempotencyKey: `timer:${timer.id}`,
          targetSessionId: session.id,
          eventType: "timer.followup",
          payload: { timer_id: timer.id, note: timer.note ?? "" },
        },
        now,
      );
      markTimerDone(this.sql, timer.id, now);
      this.kick(session.id);
    }

    for (const routine of routinesDue(this.sql, now)) {
      const session = createSession(
        this.sql,
        {
          kind: "task",
          title: routine.title,
          source: "routine_schedule",
          routineId: routine.id,
          turnId: newId("turn"),
          triggerType: "routine_schedule",
          triggerSource: routine.id,
        },
        now,
      );
      appendUserMessage(this.sql, session.id, routine.prompt, session.turn_id, now);
      enqueueEvent(
        this.sql,
        {
          idempotencyKey: `routine:${routine.id}:${routine.next_run_at ?? now}`,
          targetSessionId: session.id,
          eventType: "routine.run",
          payload: { routine_id: routine.id, title: routine.title, prompt: routine.prompt },
        },
        now,
      );
      const next = routine.once
        ? null
        : earliestRunAt(routine.crons, new Date(now), routine.timezone);
      if (routine.once) {
        markRoutineEnded(this.sql, routine.id, now);
      } else {
        markRoutineScheduled(this.sql, routine.id, next, now);
      }
      this.kick(session.id);
    }

    const nextDreaming = getSettingNumber(this.sql, "next_dreaming_at", 0);
    if (nextDreaming > 0 && nextDreaming <= now) {
      setSetting(this.sql, "next_dreaming_at", this.nextBriefingAt(now), now);
      await this.startDreaming();
    }

    resetStuckEvents(this.sql, now - 5 * 60_000, now);
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(): Promise<void> {
    const now = Date.now();
    const candidates = [
      nextTimerAt(this.sql),
      nextRoutineRunAt(this.sql),
      getSettingNumber(this.sql, "next_dreaming_at", 0) || null,
      nextPendingEventAt(this.sql),
    ].filter((value): value is number => value !== null && value > 0);
    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(Math.min(...candidates), now + 1_000));
  }

  /* ---------------------------------------------------------------- */
  /* Run engine                                                       */
  /* ---------------------------------------------------------------- */

  private kick(sessionId: string): void {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.drainSession(sessionId));
    this.locks.set(sessionId, next);
    this.ctx.waitUntil(
      next.finally(() => {
        if (this.locks.get(sessionId) === next) this.locks.delete(sessionId);
      }),
    );
  }

  private async drainSession(sessionId: string): Promise<void> {
    const now = Date.now();
    const session = getSession(this.sql, sessionId);
    const events = takePendingEvents(this.sql, sessionId, now);
    if (events.length === 0) return;
    const ids = events.map((event) => event.id);
    if (!session) {
      markEventsFailed(this.sql, ids, "session 不存在", now);
      return;
    }
    if (session.status === "cancelled") {
      dropPendingEvents(this.sql, sessionId, now);
      return;
    }
    if (session.kind === "dreaming") {
      markEventsDone(this.sql, ids, now);
      await this.runDreamingInline(sessionId);
      return;
    }

    const agentEvents: AgentEvent[] = events.map((event) => ({
      id: event.id,
      type: event.event_type,
      payload: parsePayload(event.payload_json),
    }));
    const settings = await this.readProfileSettings();
    const profile = profileFor({
      kind: session.kind,
      source: session.source,
      ...(settings.model_tier ? { modelTier: settings.model_tier } : {}),
      ...(settings.cost_tier ? { costTier: settings.cost_tier } : {}),
    });
    const llm = createLlm(this.env, {
      model: modelNameFor(profile.model_tier, this.env),
      maxOutputTokens: COST_BUDGETS[profile.cost_tier].maxOutputTokens,
    });
    const startedAt = Date.now();
    const result = await runAgent({
      llm,
      port: this.createAgentPort(sessionId, agentEvents),
      sessionId,
      events: agentEvents,
      timezone: this.timezone,
      profile,
      now: startedAt,
    }).catch((error: unknown) => ({
      outcome: "failed" as const,
      productionKind: "failed" as const,
      conclusion: null,
      tokensUsed: 0,
      error: error instanceof Error ? error.message : String(error),
    }));
    const finishedAt = Date.now();
    if (result.outcome === "failed") {
      markEventsFailed(this.sql, ids, result.error ?? "未知错误", finishedAt);
      if (session.kind !== "main_chat") {
        updateSessionStatus(this.sql, sessionId, "failed", finishedAt);
      }
    } else {
      markEventsDone(this.sql, ids, finishedAt);
    }
    recordRunTrace(
      this.sql,
      {
        sessionId,
        triggerSource: events[0]?.event_type ?? "unknown",
        batchedEventCount: events.length,
        durationMs: finishedAt - startedAt,
        tokensUsed: result.tokensUsed,
        outcome: result.outcome,
        productionKind: result.productionKind,
      },
      finishedAt,
    );
    this.syncTaskParts(sessionId);
    await this.scheduleNextAlarm();
  }

  private triggerFor(
    sessionId: string,
    events: AgentEvent[],
  ): { type: TriggerType; source: string } {
    for (const event of events) {
      const mapped = TRIGGER_BY_EVENT[event.type];
      if (!mapped) continue;
      if (event.type === "routine.run") {
        return { type: mapped.type, source: String(event.payload.routine_id ?? mapped.source) };
      }
      return mapped;
    }
    const session = getSession(this.sql, sessionId);
    return {
      type: session?.trigger_type ?? "system",
      source: session?.trigger_source ?? "manual",
    };
  }

  private createAgentPort(sessionId: string, events: AgentEvent[]): AgentPort {
    const sql = this.sql;
    // Versions this run has read. They are the baseline for memory writes, so an
    // edit the user made mid-run is refused instead of silently overwritten.
    const memoryVersions = new Map<string, number>();
    const trigger = this.triggerFor(sessionId, events);
    return {
      getCompanion: () => getCompanion(sql),
      getSystemMemory: () => {
        const instructions = getMemoryFile(sql, INSTRUCTIONS_PATH)?.content_md ?? "";
        const memoryIndex = getMemoryFile(sql, MEMORY_INDEX_PATH)?.content_md ?? "";
        recordMemoryReference(sql, INSTRUCTIONS_PATH, sessionId, Date.now());
        recordMemoryReference(sql, MEMORY_INDEX_PATH, sessionId, Date.now());
        return { instructions, memoryIndex };
      },
      getActiveTasks: () =>
        listTasks(sql)
          .filter((task) => task.status === "running" || task.status === "waiting_approval")
          .slice(0, 8)
          .map((task) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            summary: task.conclusion?.summary ?? statusSummary(task.status),
          })),
      getSessionInfo: () => {
        const session = getSession(sql, sessionId);
        return session
          ? {
              id: session.id,
              kind: session.kind,
              title: session.title,
              status: session.status,
              source: session.source,
            }
          : null;
      },
      getLineage: () => {
        const session = getSession(sql, sessionId);
        const eventTurn = events
          .map((event) => event.payload.turn_id)
          .find((value): value is string => typeof value === "string");
        return {
          turn_id: eventTurn ?? session?.turn_id ?? newId("turn"),
          trigger_type: trigger.type,
          trigger_source: trigger.source,
          origin_message_id: session?.origin_message_id ?? null,
          is_final: true,
        };
      },
      getDeliveryTarget: (): DeliveryTarget => {
        const session = getSession(sql, sessionId);
        if (!session || session.kind === "main_chat") {
          return { channel: "chat", inTimeline: true, notifyToTimeline: true };
        }
        if (session.kind === "routine_setup") {
          return { channel: `setup:${sessionId}`, inTimeline: false, notifyToTimeline: false };
        }
        return { channel: `task:${sessionId}`, inTimeline: false, notifyToTimeline: true };
      },
      getHistory: (id, limit) => this.parseHistory(id, limit),
      getTurnInput: (id) => turnInput(sql, id),
      appendAssistantMessage: (id, message) => {
        appendMessage(sql, { sessionId: id, role: "assistant", content: message }, Date.now());
      },
      appendToolMessage: (id, message) => {
        appendMessage(sql, { sessionId: id, role: "tool", content: message }, Date.now());
      },
      appendStep: (id, name, status, detail) => {
        recordStep(sql, id, name, status, detail, Date.now());
      },
      updateSessionStatus: (id, status) => {
        updateSessionStatus(sql, id, status, Date.now());
        const session = getSession(sql, id);
        if (session && session.kind === "task") this.syncTaskParts(id);
      },
      saveConclusion: (id, conclusion) => {
        recordConclusion(sql, id, conclusion, Date.now());
      },
      postMessage: (input) => this.postMessage(input),
      searchCorridor: (query, limit) =>
        listAtoms(sql, { q: query, limit, ftsVirtual: this.ftsVirtual }).items,
      listMemoryFiles: () => listMemoryFiles(sql),
      readMemoryFile: (path) => {
        const file = getMemoryFile(sql, safeMemoryPath(path));
        if (!file) return null;
        memoryVersions.set(file.path, file.version);
        recordMemoryReference(sql, file.path, sessionId, Date.now());
        return {
          path: file.path,
          title: file.title,
          content_md: file.content_md,
          version: file.version,
        };
      },
      writeMemoryFile: (path, content, title, expectedVersion) => {
        const safe = safeMemoryPath(path);
        const row = getMemoryRow(sql, safe);
        const baseline = expectedVersion ?? memoryVersions.get(safe);
        if (baseline === undefined && row && row.updated_by === "user") {
          return {
            status: "conflict",
            path: safe,
            version: row.version,
            expected_version: null,
          };
        }
        const outcome = writeMemoryFileByAgent(
          sql,
          {
            path: safe,
            content_md: content,
            ...(title ? { title } : {}),
            expected_version: baseline ?? null,
          },
          "agent",
          sessionId,
          Date.now(),
        );
        if (outcome.status === "written") memoryVersions.set(safe, outcome.version);
        return outcome;
      },
      setFollowUp: (dueAt, note) => {
        createFollowUpTimer(sql, { dueAt, note, sessionId }, Date.now());
        void this.scheduleNextAlarm();
      },
      createTask: ({ title, prompt }) => {
        const parent = getSession(sql, sessionId);
        const task = this.createTaskSession(title, prompt, "agent_delegation", {
          turnId: parent?.turn_id ?? null,
          originMessageId: parent?.origin_message_id ?? null,
        });
        return {
          id: task.id,
          title: task.title,
          status: task.status,
          summary: task.conclusion?.summary ?? statusSummary(task.status),
        };
      },
      spawnTask: (taskId) => this.spawnTask(taskId),
      createRoutine: (draft: RoutineDraft) => {
        const crons =
          draft.times.length > 0 ? draft.times.map(cronForTime) : [draft.cronExpr ?? ""];
        const routine = createRoutine(
          sql,
          {
            title: draft.title,
            prompt: draft.instruction,
            crons,
            times: draft.times,
            timezone: draft.timezone,
            once: draft.once,
          },
          Date.now(),
        );
        void this.scheduleNextAlarm();
        return {
          routine,
          scheduleLabel: scheduleLabel(routine.times, routine.crons),
          nextRuns: routine.crons
            .map((expression) => nextRunAt(expression, new Date(), routine.timezone))
            .filter((value): value is number => value !== null)
            .sort()
            .slice(0, 3)
            .map((value) => new Date(value).toISOString()),
        };
      },
      listTasks: (filter) =>
        listTasks(sql, filter).map((task) => ({
          id: task.id,
          title: task.title,
          status: task.status,
          source: task.source,
          summary: task.conclusion?.summary ?? statusSummary(task.status),
        })),
      createApproval: (input) => {
        const session = getSession(sql, input.sessionId);
        const approvalId = createApproval(
          sql,
          {
            sessionId: input.sessionId,
            workflowId: session?.workflow_id ?? null,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            params: input.params,
            expiresAt: input.expiresAt,
          },
          Date.now(),
        );
        return { approvalId };
      },
      getApproval: (approvalId) => {
        const row = getApprovalRow(sql, approvalId);
        if (!row) return null;
        return {
          id: row.id,
          sessionId: row.session_id,
          toolName: row.tool_name,
          toolCallId: row.tool_call_id,
          params: parsePayload(row.params_json) as Record<string, string>,
          status: row.status,
        } satisfies ApprovalRecord;
      },
      sendApprovedEmail: async (params) => {
        const result = await sendEmail(this.env, {
          to: params.to ?? "",
          subject: params.subject ?? "",
          body: params.body ?? "",
        });
        return result.detail;
      },
      fetchPage: (url) => fetchPageText(url),
      searchWeb: (query) => searchWeb(this.env, query),
    };
  }

  private parseHistory(sessionId: string, limit: number): AgentMessage[] {
    const messages: AgentMessage[] = [];
    for (const row of getRecentMessages(this.sql, sessionId, limit)) {
      if (row.role === "user") {
        const content = parseStored<StoredUserContent>(row.content_json, { text: "" });
        messages.push({ role: "user", content: content.text });
        continue;
      }
      if (row.role === "assistant") {
        const content = parseStored<StoredAssistantContent>(row.content_json, {
          text: "",
          toolCalls: [],
        });
        messages.push({
          role: "assistant",
          content: content.text,
          toolCalls: (content.toolCalls ?? []) as ToolCall[],
        });
        continue;
      }
      if (row.role === "tool") {
        const content = parseStored<StoredToolContent>(row.content_json, {
          toolCallId: "",
          name: "unknown",
          content: "",
        });
        messages.push({
          role: "tool",
          toolCallId: content.toolCallId,
          name: content.name,
          content: content.content,
        });
      }
    }
    return messages;
  }

  private postMessage(input: {
    channel: string;
    parts: OutboxMessage["parts"];
    notified: boolean;
    isFinal: boolean;
    lineage: MessageLineage;
  }): OutboxMessage {
    const message = appendOutboxMessage(
      this.sql,
      {
        targetChannel: input.channel,
        parts: input.parts,
        lineage: input.lineage,
        notified: input.notified,
      },
      Date.now(),
    );
    if (this.ctx.getWebSockets().length > 0) {
      this.broadcast({ type: "outbox.message", message });
      markOutboxSent(this.sql, [message.id]);
    }
    return message;
  }

  private syncTaskParts(taskId: string): void {
    const task = getTask(this.sql, taskId);
    if (!task) return;
    const summary = task.conclusion?.summary ?? statusSummary(task.status);
    const rows = this.sql
      .exec<{ id: string; parts_json: string }>(
        `SELECT id, parts_json FROM outbox WHERE parts_json LIKE '%"task_status"%'`,
      )
      .toArray();
    for (const row of rows) {
      const parts = parsePayload(row.parts_json);
      if (!Array.isArray(parts)) continue;
      let changed = false;
      const updated = parts.map((part) => {
        const candidate = part as { type?: string; task_id?: string };
        if (candidate.type !== "task_status" || candidate.task_id !== taskId) return part;
        changed = true;
        return { ...(part as object), status: task.status, summary } as typeof part;
      });
      if (!changed) continue;
      this.sql.exec(
        `UPDATE outbox SET parts_json = ? WHERE id = ?`,
        JSON.stringify(updated),
        row.id,
      );
    }
    this.broadcast({ type: "task.status_update", task_id: taskId, status: task.status });
  }
}

export const getHub = (env: Env): DurableObjectStub<UserHub> =>
  env.USER_HUB.get(env.USER_HUB.idFromName("owner"));
