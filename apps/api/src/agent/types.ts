import type {
  Companion,
  CorridorAtom,
  MemoryFileSummary,
  MemoryWriteOutcome,
  MessageLineage,
  MessagePart,
  OutboxMessage,
  Routine,
  SessionKind,
  TaskSource,
  TaskStatus,
  TriggerType,
} from "@shiguang/shared";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type AgentMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  messages: AgentMessage[];
  tools: ToolDefinition[];
}

export interface LlmTurn {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
}

export interface LlmAdapter {
  readonly name: string;
  readonly isMock: boolean;
  complete(request: LlmRequest): Promise<LlmTurn>;
}

export interface AgentEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  title: string;
  status: TaskStatus;
  source: TaskSource;
}

export interface ActiveTaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  summary: string;
}

export interface TaskConclusionSummary {
  id: string;
  title: string;
  status: TaskStatus;
  source: TaskSource;
  summary: string;
}

export interface MemoryReadResult {
  path: string;
  title: string;
  content_md: string;
  version: number;
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  toolName: string;
  toolCallId: string;
  params: Record<string, string>;
  status: "pending" | "approved" | "rejected" | "expired";
}

/** Where a run's output goes and how it reaches the main conversation. */
export interface DeliveryTarget {
  channel: string;
  /** Messages in this channel always belong to the main conversation timeline. */
  inTimeline: boolean;
  /** A user-facing message here may be pushed into the main timeline. */
  notifyToTimeline: boolean;
}

export interface RoutineDraft {
  title: string;
  instruction: string;
  times: string[];
  cronExpr?: string;
  timezone: string;
  once: boolean;
}

export interface RoutineCreation {
  routine: Routine;
  scheduleLabel: string;
  nextRuns: string[];
}

export interface AgentPort {
  getCompanion(): Companion;
  getSystemMemory(): { instructions: string; memoryIndex: string };
  getActiveTasks(): ActiveTaskSummary[];
  getSessionInfo(sessionId: string): SessionInfo | null;
  getLineage(sessionId: string): MessageLineage;
  getDeliveryTarget(sessionId: string): DeliveryTarget;

  getHistory(sessionId: string, limit: number): AgentMessage[];
  getTurnInput(sessionId: string): string;
  appendAssistantMessage(sessionId: string, message: { text: string; toolCalls: ToolCall[] }): void;
  appendToolMessage(
    sessionId: string,
    message: { toolCallId: string; name: string; content: string },
  ): void;
  appendStep(
    sessionId: string,
    name: string,
    status: "started" | "done" | "failed",
    detail: string,
  ): void;
  updateSessionStatus(sessionId: string, status: TaskStatus): void;
  saveConclusion(sessionId: string, conclusion: RunConclusionPayload): void;

  postMessage(input: {
    channel: string;
    parts: MessagePart[];
    notified: boolean;
    isFinal: boolean;
    lineage: MessageLineage;
  }): OutboxMessage;

  searchCorridor(query: string, limit: number): CorridorAtom[];
  listMemoryFiles(): MemoryFileSummary[];
  readMemoryFile(path: string): MemoryReadResult | null;
  /**
   * Writes a memory file. `expectedVersion` is the version the agent based its
   * content on; when the file moved on, the write is refused instead of
   * overwriting the newer content.
   */
  writeMemoryFile(
    path: string,
    content: string,
    title?: string,
    expectedVersion?: number,
  ): MemoryWriteOutcome;

  setFollowUp(dueAt: number, note: string): void;
  createTask(input: { title: string; prompt: string; sourceSessionId: string }): {
    id: string;
    title: string;
    status: TaskStatus;
    summary: string;
  };
  spawnTask(taskId: string): Promise<void>;
  createRoutine(draft: RoutineDraft): RoutineCreation;

  listTasks(filter: { status?: TaskStatus; source?: TaskSource }): TaskConclusionSummary[];

  createApproval(input: {
    sessionId: string;
    toolCallId: string;
    toolName: string;
    params: Record<string, string>;
    editableFields: Array<{
      key: string;
      label: string;
      type: "text" | "textarea" | "datetime";
      value: string;
    }>;
    expiresAt: number;
  }): { approvalId: string };

  getApproval(approvalId: string): ApprovalRecord | null;
  sendApprovedEmail(params: Record<string, string>): Promise<string>;

  fetchPage(url: string): Promise<string>;
  searchWeb(query: string): Promise<string>;
}

export interface RunConclusionPayload {
  kind: "success" | "partial" | "degraded" | "failed";
  summary: string;
  user_facing_message?: string;
}

export type { TriggerType };
