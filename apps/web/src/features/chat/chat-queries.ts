import { chatApi } from "@/features/chat/api";
import { tasksApi } from "@/features/tasks";
import type { ArtifactRef, ChatSendRequest, UserMessage } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { queryKeys } from "@/lib/query-keys";
import { clearPendingHandoff } from "./handoff";

export interface SendChatVariables {
  content: string;
  tempId: string;
  momentIds: string[];
  threadIds: string[];
  artifactRefs: ArtifactRef[];
}

export const buildChatSendPayload = (variables: SendChatVariables): ChatSendRequest => ({
  ...(variables.content ? { text: variables.content } : {}),
  ...(variables.momentIds.length > 0 ? { handoff_moment_ids: variables.momentIds } : {}),
  ...(variables.threadIds.length > 0 ? { handoff_thread_ids: variables.threadIds } : {}),
  ...(variables.artifactRefs.length > 0 ? { artifact_refs: variables.artifactRefs } : {}),
  channel: "web",
  client_event_id: crypto.randomUUID(),
});

export const buildOptimisticChatMessage = (variables: SendChatVariables): UserMessage => {
  const { content, tempId, momentIds, threadIds, artifactRefs } = variables;
  const display =
    content ||
    (artifactRefs.length > 0
      ? `想和你聊聊这 ${artifactRefs.length} 份交付。`
      : threadIds.length > 0
        ? `想和你聊聊这 ${threadIds.length} 条线索。`
        : `想和你聊聊这 ${momentIds.length} 条记录。`);
  return {
    id: tempId,
    session_id: "main",
    channel: "web",
    content: display,
    turn_id: null,
    created_at: new Date().toISOString(),
  };
};

// 发送成功后先等聊天历史失效完成再移除乐观消息，避免列表闪烁。
export const invalidateChatAfterSend = async (queryClient: QueryClient): Promise<void> => {
  await queryClient.invalidateQueries({ queryKey: queryKeys.chat });
  void queryClient.invalidateQueries({ queryKey: queryKeys.stream });
};

export const useChatHistoryQuery = () =>
  useQuery({
    queryKey: queryKeys.chat,
    queryFn: () => chatApi.chatHistory({ limit: 100 }),
    refetchInterval: 8_000,
  });

export const useChatHasWaitingTask = (): boolean => {
  const tasksQuery = useQuery({
    queryKey: queryKeys.tasks,
    queryFn: () => tasksApi.listTasks(),
    staleTime: 10_000,
  });
  return (tasksQuery.data?.tasks ?? []).some((task) => task.status === "waiting");
};

export const useSendChatMutation = (handlers: {
  onOptimisticAdd: (message: UserMessage) => void;
  onOptimisticRemove: (tempId: string) => void;
  onSentClear: () => void;
  onSendError: (message: string, restoreContent: string) => void;
}) => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: SendChatVariables) => {
      const result = await chatApi.sendChat(buildChatSendPayload(variables));
      return { result, tempId: variables.tempId };
    },
    onMutate: (variables) => {
      handlers.onOptimisticAdd(buildOptimisticChatMessage(variables));
    },
    onSuccess: async (_data, variables) => {
      handlers.onSentClear();
      clearPendingHandoff();
      await invalidateChatAfterSend(queryClient);
      handlers.onOptimisticRemove(variables.tempId);
    },
    onError: (error, variables) => {
      handlers.onOptimisticRemove(variables.tempId);
      handlers.onSendError(error instanceof Error ? error.message : "发送失败", variables.content);
    },
  });
};
