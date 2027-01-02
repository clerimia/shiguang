import type {
  AcceptedResponse,
  ChatHistoryResponse,
  ChatSearchResponse,
  ChatSendRequest,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const chatApi = {
  /* Chat */
  chatHistory: (params: { cursor?: string; limit?: number } = {}) =>
    request<ChatHistoryResponse>(`/api/chat/history${qs(params)}`),
  sendChat: (input: ChatSendRequest) =>
    request<AcceptedResponse>("/api/chat/send", { method: "POST", body: input }),
  searchChat: (q: string, limit?: number) =>
    request<ChatSearchResponse>(`/api/chat/search${qs({ q, limit })}`),
};
