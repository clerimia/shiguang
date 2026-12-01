import type {
  Companion,
  CorridorAtom,
  MemoryFileSummary,
  MemoryWriteOutcome,
  OutboxCard,
  RenderType,
  SessionKind,
  TaskStatus,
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
}

export interface ActiveTaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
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

export interface AgentPort {
  getCompanion(): Companion;
  getSystemMemory(): { instructions: string; memoryIndex: string };
  getActiveTasks(): ActiveTaskSummary[];
  getSessionInfo(sessionId: string): SessionInfo | null;

  getHistory(sessionId: string, limit: number): AgentMessage[];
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

  postOutbox(input: {
    targetChannel: string;
    renderType: RenderType;
    payload: unknown;
  }): OutboxCard;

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
  };
  spawnTask(taskId: string): Promise<void>;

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

export const targetChannelFor = (session: SessionInfo): string =>
  session.kind === "main_chat"
    ? "chat"
    : session.kind === "task"
      ? `task:${session.id}`
      : `task:${session.id}`;
