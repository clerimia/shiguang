import {
  defaultNotificationPreferences,
  type ChatHistoryResponse,
  type OutboxMessage,
  type UserMessage,
  type WsFrame,
} from "@shiguang/shared";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import * as notifications from "../lib/notifications";
import { queryKeys } from "../lib/query-keys";
import { routeWsFrame, type WsNotifyDispatcher } from "../lib/ws-frame-router";

const now = "2026-12-28T10:00:00.000Z";

const makeOutbox = (overrides: Partial<OutboxMessage> = {}): OutboxMessage => ({
  id: "msg_1",
  target_channel: "chat",
  channel: "web",
  parts: [{ type: "text", text: "你好" }],
  notified: true,
  dispatch_status: "sent",
  created_at: now,
  lineage: {
    turn_id: "turn_1",
    trigger_type: "routine_schedule",
    trigger_source: "daily",
    origin_message_id: null,
    source_channel: "web",
    is_final: true,
  },
  ...overrides,
});

const makeUserMessage = (id = "user_1"): UserMessage => ({
  id,
  session_id: "main",
  channel: "web",
  content: "hello",
  turn_id: "turn_1",
  created_at: now,
});

const makeArtifact = (id = "art_1", task_id: string | null = "task_1") => ({
  id,
  title: "统计报表",
  type: "document" as const,
  mime_type: "text/markdown",
  language: null,
  current_version: 2,
  size_bytes: 120,
  summary: "摘要",
  task_id,
  run_id: null,
  source_machine_path: null,
  created_at: now,
  updated_at: now,
});

const createHarness = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
  const notify = vi.fn<WsNotifyDispatcher>();
  const dispatch = (frame: WsFrame) => routeWsFrame(frame, { queryClient, notify });
  return { queryClient, invalidateSpy, notify, dispatch };
};

describe("routeWsFrame", () => {
  it("ignores ping frames", () => {
    const { invalidateSpy, notify, dispatch } = createHarness();
    dispatch({ type: "ping" });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("invalidates briefings on briefing.updated and notifies only when notify is true", async () => {
    const { invalidateSpy, notify, dispatch } = createHarness();
    const briefingSpy = vi.spyOn(notifications, "notifyBriefing").mockResolvedValue(true);

    dispatch({ type: "briefing.updated", date: "2026-12-28", period: "morning", notify: false });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.briefings });
    expect(notify).not.toHaveBeenCalled();

    const frame: WsFrame = {
      type: "briefing.updated",
      date: "2026-12-28",
      period: "evening",
      notify: true,
    };
    dispatch(frame);
    expect(notify).toHaveBeenCalledTimes(1);
    const prefs = { ...defaultNotificationPreferences, enabled: true };
    await notify.mock.calls[0]![0](prefs);
    expect(briefingSpy).toHaveBeenCalledWith(frame, prefs);
    briefingSpy.mockRestore();
  });

  it("invalidates artifacts with exact: true so immutable version entries stay fresh", () => {
    const { queryClient, invalidateSpy, dispatch } = createHarness();
    const artifact = makeArtifact("art_42", "task_9");
    const versionKey = queryKeys.artifactVersion("art_42", 1);
    queryClient.setQueryData(queryKeys.artifacts, { items: [artifact], next_cursor: null });
    queryClient.setQueryData(queryKeys.artifact("art_42"), { artifact });
    queryClient.setQueryData(versionKey, { artifact_id: "art_42", version: 1 });

    dispatch({ type: "artifact.published", artifact });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.artifacts });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.artifact("art_42"),
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.task("task_9") });
    expect(queryClient.getQueryState(queryKeys.artifact("art_42"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(versionKey)?.isInvalidated).toBe(false);
  });

  it("routes outbox, message.created, and approval.created frames with dedup and exact artifact invalidation", async () => {
    const { queryClient, invalidateSpy, notify, dispatch } = createHarness();
    const msgSpy = vi.spyOn(notifications, "notifyMessage").mockResolvedValue(true);

    const existing = makeOutbox({ id: "existing" });
    queryClient.setQueryData<ChatHistoryResponse>(queryKeys.chat, {
      messages: [existing],
      user_messages: [],
      next_cursor: null,
    });
    const versionKey = queryKeys.artifactVersion("art_1", 1);
    queryClient.setQueryData(versionKey, { artifact_id: "art_1", version: 1 });

    const message = makeOutbox({
      id: "new_msg",
      target_channel: "task:t_7",
      parts: [
        { type: "memory_update", paths: ["people/a.md"] },
        { type: "briefing", date: "2026-12-28", highlights: [], pending_reminders: [] },
        {
          type: "artifact",
          artifact_id: "art_1",
          artifact_type: "document",
          title: "A",
          version: 2,
        },
        {
          type: "artifact",
          artifact_id: "art_1",
          artifact_type: "document",
          title: "A",
          version: 2,
        },
      ],
    });

    dispatch({ type: "outbox.message", message });
    dispatch({ type: "message.created", message });

    expect(queryClient.getQueryData<ChatHistoryResponse>(queryKeys.chat)?.messages).toHaveLength(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.memories });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.memory() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.briefings });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.task("t_7") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.artifact("art_1"),
      exact: true,
    });
    expect(queryClient.getQueryState(versionKey)?.isInvalidated).toBe(false);

    const prefs = { ...defaultNotificationPreferences, enabled: true };
    await notify.mock.calls[0]![0](prefs);
    expect(msgSpy).toHaveBeenCalledWith(message, prefs);

    invalidateSpy.mockClear();
    notify.mockClear();
    dispatch({
      type: "approval.created",
      message: makeOutbox({ id: "silent", notified: false, target_channel: "chat" }),
    });
    expect(notify).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<ChatHistoryResponse>(queryKeys.chat)?.messages).toHaveLength(2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks });
    msgSpy.mockRestore();
  });

  it("appends user_message.created without duplicating existing ids", () => {
    const { queryClient, dispatch } = createHarness();
    const u1 = makeUserMessage("u1");
    queryClient.setQueryData<ChatHistoryResponse>(queryKeys.chat, {
      messages: [],
      user_messages: [u1],
      next_cursor: null,
    });

    dispatch({ type: "user_message.created", message: u1 });
    dispatch({ type: "user_message.created", message: makeUserMessage("u2") });

    const ids = queryClient
      .getQueryData<ChatHistoryResponse>(queryKeys.chat)
      ?.user_messages.map((item) => item.id);
    expect(ids).toEqual(["u1", "u2"]);
  });

  it("invalidates machine settings and welcome-machines on machine.status_update", () => {
    const { invalidateSpy, dispatch } = createHarness();
    dispatch({ type: "machine.status_update", node_id: "m_1", status: "online" });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.settingsMachine });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.settingsOverview });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.welcomeMachines });
  });

  it("routes approval.resolved, task.status_update, moments.updated, and dreaming.completed", () => {
    const { invalidateSpy, dispatch } = createHarness();

    dispatch({ type: "approval.resolved", approval_id: "ap_1", status: "approved" });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.chat });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.approvals });

    invalidateSpy.mockClear();
    dispatch({ type: "task.status_update", task_id: "t_1", status: "done" });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.tasks });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.task("t_1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.chat });

    invalidateSpy.mockClear();
    dispatch({ type: "moments.updated" });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.stream });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.streamThreads });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.streamTags });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.streamThread() });

    invalidateSpy.mockClear();
    dispatch({ type: "dreaming.completed", run_id: "run_1", changed_files_count: 2 });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.memories });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.memory() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.chat });
  });
});
