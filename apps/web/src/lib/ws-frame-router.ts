import type { ChatHistoryResponse, NotificationPreferences, WsFrame } from "@shiguang/shared";
import { notificationCategory } from "@shiguang/shared";
import type { QueryClient } from "@tanstack/react-query";
import { notifyBriefing, notifyMessage } from "./notifications";
import {
  invalidateArtifactQueries,
  invalidateMachineQueries,
  invalidateStreamQueries,
  queryKeys,
} from "./query-keys";

export type WsNotifyDispatcher = (
  send: (preferences: NotificationPreferences) => Promise<boolean>,
) => void;

export interface WsFrameRouterDeps {
  queryClient: QueryClient;
  notify: WsNotifyDispatcher;
}

export const routeWsFrame = (frame: WsFrame, { queryClient, notify }: WsFrameRouterDeps): void => {
  switch (frame.type) {
    case "ping":
      return;

    case "briefing.updated": {
      void queryClient.invalidateQueries({ queryKey: queryKeys.briefings });
      if (frame.notify) notify((preferences) => notifyBriefing(frame, preferences));
      return;
    }

    case "outbox.message":
    case "message.created":
    case "approval.created": {
      const message = frame.message;
      if (message.parts.some((part) => part.type === "memory_update")) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.memories });
        void queryClient.invalidateQueries({ queryKey: queryKeys.memory() });
      }
      if (message.parts.some((part) => part.type === "briefing")) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.briefings });
      }
      void invalidateArtifactQueries(
        queryClient,
        message.parts.flatMap((part) => (part.type === "artifact" ? [part.artifact_id] : [])),
      );
      if (message.notified) {
        if (notificationCategory(message)) {
          notify((preferences) => notifyMessage(message, preferences));
        }
        queryClient.setQueryData<ChatHistoryResponse>(queryKeys.chat, (current) => {
          if (!current) return current;
          if (current.messages.some((item) => item.id === message.id)) return current;
          return { ...current, messages: [...current.messages, message] };
        });
      }
      if (message.target_channel.startsWith("task:")) {
        const taskId = message.target_channel.slice("task:".length);
        void queryClient.invalidateQueries({ queryKey: queryKeys.task(taskId) });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      return;
    }

    case "user_message.created": {
      queryClient.setQueryData<ChatHistoryResponse>(queryKeys.chat, (current) => {
        if (!current) return current;
        if (current.user_messages.some((item) => item.id === frame.message.id)) return current;
        return { ...current, user_messages: [...current.user_messages, frame.message] };
      });
      return;
    }

    case "approval.resolved": {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      void queryClient.invalidateQueries({ queryKey: queryKeys.approvals });
      return;
    }

    case "task.status_update": {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      void queryClient.invalidateQueries({ queryKey: queryKeys.task(frame.task_id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      return;
    }

    case "artifact.published": {
      void invalidateArtifactQueries(queryClient, [frame.artifact.id]);
      if (frame.artifact.task_id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.task(frame.artifact.task_id) });
      }
      return;
    }

    case "machine.status_update": {
      void invalidateMachineQueries(queryClient);
      return;
    }

    case "moments.updated": {
      void invalidateStreamQueries(queryClient);
      return;
    }

    case "dreaming.completed": {
      void queryClient.invalidateQueries({ queryKey: queryKeys.memories });
      void queryClient.invalidateQueries({ queryKey: queryKeys.memory() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      return;
    }
  }
};
