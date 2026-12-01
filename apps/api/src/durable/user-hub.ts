import { DurableObject } from "cloudflare:workers";
import type {
  AcceptedResponse,
  ApprovalResolveRequest,
  Bootstrap,
  ChatHistoryResponse,
  ChatSendRequest,
  Companion,
  CompanionUpdate,
  CorridorAtom,
  CorridorListResponse,
  CorridorThread,
  CreateAtomRequest,
  CreateTaskRequest,
  InspectorOverview,
  MemoryFile,
  MemorySaveRequest,
  MemoryTree,
  OutboxCard,
  Routine,
  RoutineCreateRequest,
  RoutineUpdateRequest,
  Task,
  TaskDetail,
  TaskReplyRequest,
  TaskStatus,
  UpdateAtomRequest,
  WsFrame,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import type { DreamingInput, DreamingResult } from "../agent/dreaming";
import { reflectDreaming } from "../agent/dreaming";
import { createLlm } from "../agent/llm";
import { runAgent } from "../agent/runner";
import {
  targetChannelFor,
  type AgentEvent,
  type AgentMessage,
  type AgentPort,
  type ApprovalRecord,
  type ToolCall,
} from "../agent/types";
import type { Env } from "../env";
import { nextRunAt } from "../lib/cron";
import { ApiError, conflict } from "../lib/errors";
import { safeMemoryPath, truncate } from "../lib/text";
import { nextDailyAt } from "../lib/time";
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
  saveMemoryFileByUser,
  writeMemoryFileByAgent,
} from "./repos/memory";
import {
  appendOutbox,
  countPendingOutbox,
  listOutbox,
  listRecentOutbox,
  markOutboxSent,
  updateApprovalCard,
} from "./repos/outbox";
import {
  createFollowUpTimer,
  createRoutine,
  deleteRoutine,
  dueTimers,
  listActiveTimers,
  listRoutines,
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
  listTasks,
  listUserMessages,
  recordRunTrace,
  recordStep,
  setSessionWorkflow,
  taskConclusionsSince,
  updateSessionStatus,
  type StoredAssistantContent,
  type StoredToolContent,
  type StoredUserContent,
} from "./repos/sessions";
import {
  getCompanion,
  getSetting,
  getSettingNumber,
  setSetting,
  updateCompanion,
} from "./repos/settings";

const IMAGE_KEY_PATTERN = /^media\/[A-Za-z0-9._-]+$/;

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
        setSetting(this.sql, "next_dreaming_at", nextDailyAt(3, 0, this.timezone, now), now);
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
    return updateCompanion(this.sql, update, Date.now());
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
    const messages = listOutbox(this.sql, "chat", before, limit);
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
    const queued = enqueueEvent(
      this.sql,
      {
        idempotencyKey: `chat:${input.client_event_id ?? newId("client")}`,
        targetSessionId: "main",
        eventType: handoffIds.length > 0 ? "handoff" : "chat.message",
        payload: { text, handoff_root_ids: handoffIds, handoff },
      },
      now,
    );
    if (!queued.inserted) {
      return { accepted: true, event_id: queued.id, session_id: "main" };
    }
    const display = text || `想和你聊聊这 ${handoffIds.length} 条回廊记录。`;
    appendUserMessage(this.sql, "main", display, now);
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
      updateApprovalCard(this.sql, approvalId, "expired");
      throw conflict("审批已超过 48 小时有效期");
    }
    const status = input.decision === "approve" ? "approved" : "rejected";
    resolveApprovalRow(this.sql, approvalId, status, now);
    updateApprovalCard(this.sql, approvalId, status);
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

  async listTaskItems(status?: TaskStatus): Promise<Task[]> {
    await this.ready;
    return listTasks(this.sql, status);
  }

  async createTask(input: CreateTaskRequest): Promise<Task> {
    await this.ready;
    const task = this.createTaskSession(input.title.trim(), input.prompt.trim(), "user");
    void this.spawnTask(task.id);
    await this.scheduleNextAlarm();
    return task;
  }

  async taskDetail(id: string): Promise<TaskDetail | null> {
    await this.ready;
    const task = getTask(this.sql, id);
    if (!task) return null;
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
    if (!session || !["task", "routine_run"].includes(session.kind)) {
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
    appendUserMessage(this.sql, id, input.text, now);
    updateSessionStatus(this.sql, id, "running", now);
    this.syncTaskCard(id);
    this.kick(id);
    await this.scheduleNextAlarm();
    return { accepted: true, event_id: queued.id, session_id: id };
  }

  async cancelTask(id: string): Promise<boolean> {
    await this.ready;
    const session = getSession(this.sql, id);
    if (!session || !["task", "routine_run"].includes(session.kind)) return false;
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
      updateApprovalCard(this.sql, approval.id, "expired");
    }
    this.syncTaskCard(id);
    await this.scheduleNextAlarm();
    return true;
  }

  private createTaskSession(title: string, prompt: string, origin: string): Task {
    const now = Date.now();
    const session = createSession(this.sql, { kind: "task", title }, now);
    appendUserMessage(this.sql, session.id, prompt, now);
    this.postOutboxCard({
      targetChannel: "chat",
      renderType: "task_portal_card",
      payload: {
        task_id: session.id,
        title,
        status: "running",
        summary: `${origin === "agent" ? "由助手拆解" : "手动创建"} · ${truncate(prompt, 60)}`,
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

  async createRoutineItem(input: RoutineCreateRequest): Promise<Routine> {
    await this.ready;
    const now = Date.now();
    const routine = createRoutine(
      this.sql,
      { title: input.title.trim(), prompt: input.prompt.trim(), cronExpr: input.cron_expr.trim() },
      now,
      this.timezone,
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
        ...(input.cron_expr !== undefined ? { cronExpr: input.cron_expr } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
      Date.now(),
      this.timezone,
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
    createSession(this.sql, { id: sessionId, kind: "dreaming", title: "Dreaming 记忆整理" }, now);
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
        // The file was not part of the gather snapshot; refuse to guess.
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
      this.postOutboxCard({
        targetChannel: "chat",
        renderType: "briefing_card",
        payload: result.briefing,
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
      // Ignore malformed client frames.
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // Already closed.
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
        // A dead socket is cleaned up by the runtime.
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
      updateApprovalCard(this.sql, approval.id, "expired");
      const session = getSession(this.sql, approval.session_id);
      if (session && session.kind !== "main_chat" && session.status === "waiting_approval") {
        updateSessionStatus(this.sql, session.id, "failed", now);
        this.syncTaskCard(session.id);
      }
    }

    for (const timer of dueTimers(this.sql, now)) {
      const session = createSession(
        this.sql,
        { kind: "routine_run", title: `跟进：${truncate(timer.note ?? "定时提醒", 40)}` },
        now,
      );
      appendUserMessage(this.sql, session.id, `[跟进闹钟] ${timer.note ?? "到点了"}`, now);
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
        { kind: "routine_run", title: routine.title, routineId: routine.id },
        now,
      );
      appendUserMessage(this.sql, session.id, routine.prompt, now);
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
      markRoutineScheduled(
        this.sql,
        routine.id,
        nextRunAt(routine.cron_expr, new Date(now), this.timezone),
        now,
      );
      this.kick(session.id);
    }

    const nextDreaming = getSettingNumber(this.sql, "next_dreaming_at", 0);
    if (nextDreaming > 0 && nextDreaming <= now) {
      setSetting(this.sql, "next_dreaming_at", nextDailyAt(3, 0, this.timezone, now), now);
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
    const startedAt = Date.now();
    const result = await runAgent({
      llm: createLlm(this.env),
      port: this.createAgentPort(sessionId),
      sessionId,
      events: agentEvents,
      timezone: this.timezone,
      now: startedAt,
    }).catch((error: unknown) => ({
      outcome: "failed" as const,
      tokensUsed: 0,
      error: error instanceof Error ? error.message : String(error),
    }));
    const finishedAt = Date.now();
    if (result.outcome === "failed") {
      markEventsFailed(this.sql, ids, result.error ?? "未知错误", finishedAt);
      this.postOutboxCard({
        targetChannel: targetChannelFor({
          id: session.id,
          kind: session.kind,
          title: session.title,
          status: session.status,
        }),
        renderType: "text_bubble",
        payload: {
          markdown: `这一步没能跑通：${result.error ?? "未知错误"}\n\n可以稍后重试，或在「任务」里中止我。`,
        },
      });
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
      },
      finishedAt,
    );
    this.syncTaskCard(sessionId);
    await this.scheduleNextAlarm();
  }

  private createAgentPort(sessionId: string): AgentPort {
    const sql = this.sql;
    // Versions this run has read. They are the baseline for memory writes, so an
    // edit the user made mid-run is refused instead of silently overwritten.
    const memoryVersions = new Map<string, number>();
    return {
      getCompanion: () => getCompanion(sql),
      getSystemMemory: () => {
        const instructions = getMemoryFile(sql, INSTRUCTIONS_PATH)?.content_md ?? "";
        const memoryIndex = getMemoryFile(sql, MEMORY_INDEX_PATH)?.content_md ?? "";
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
            summary: task.summary,
          })),
      getSessionInfo: () => {
        const session = getSession(sql, sessionId);
        return session
          ? { id: session.id, kind: session.kind, title: session.title, status: session.status }
          : null;
      },
      getHistory: (id, limit) => this.parseHistory(id, limit),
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
        if (session && session.kind !== "main_chat") this.syncTaskCard(id);
      },
      postOutbox: (input) => this.postOutboxCard(input),
      searchCorridor: (query, limit) =>
        listAtoms(sql, { q: query, limit, ftsVirtual: this.ftsVirtual }).items,
      listMemoryFiles: () => listMemoryFiles(sql),
      readMemoryFile: (path) => {
        const file = getMemoryFile(sql, safeMemoryPath(path));
        if (!file) return null;
        memoryVersions.set(file.path, file.version);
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
          // The user edited this file and we have not read it in this run.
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
      createTask: ({ title, prompt, sourceSessionId }) => {
        const task = this.createTaskSession(title, prompt, "agent");
        void sourceSessionId;
        return { id: task.id, title: task.title };
      },
      spawnTask: (taskId) => this.spawnTask(taskId),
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

  private postOutboxCard(input: {
    targetChannel: string;
    renderType: OutboxCard["render_type"];
    payload: unknown;
  }): OutboxCard {
    const card = appendOutbox(
      this.sql,
      {
        targetChannel: input.targetChannel,
        renderType: input.renderType,
        payload: input.payload,
      },
      Date.now(),
    );
    if (this.ctx.getWebSockets().length > 0) {
      this.broadcast({ type: "outbox.message", message: card });
      markOutboxSent(this.sql, [card.id]);
    }
    return card;
  }

  private syncTaskCard(taskId: string): void {
    const task = getTask(this.sql, taskId);
    if (!task) return;
    const rows = this.sql
      .exec<{ id: string; payload_json: string }>(
        `SELECT id, payload_json FROM outbox WHERE render_type = 'task_portal_card'`,
      )
      .toArray();
    for (const row of rows) {
      const payload = parsePayload(row.payload_json) as {
        task_id?: string;
        status?: string;
        summary?: string;
      };
      if (payload.task_id !== taskId) continue;
      payload.status = task.status;
      payload.summary = task.summary;
      this.sql.exec(
        `UPDATE outbox SET payload_json = ? WHERE id = ?`,
        JSON.stringify(payload),
        row.id,
      );
    }
    this.broadcast({ type: "task.status_update", task_id: taskId, status: task.status });
  }
}

export const getHub = (env: Env): DurableObjectStub<UserHub> =>
  env.USER_HUB.get(env.USER_HUB.idFromName("owner"));
