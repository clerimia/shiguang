import type { ChatHistoryResponse, WsFrame } from "@shiguang/shared";
import { notificationCategory, wsFrameSchema } from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { canNotify, notifyBriefing, notifyMessage } from "./notifications";

type RealtimeStatus = "connecting" | "online" | "offline";

const RealtimeContext = createContext<{ status: RealtimeStatus }>({ status: "connecting" });

export const useRealtime = () => useContext(RealtimeContext);

export const RealtimeProvider = ({ children }: { children: ReactNode }) => {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>("connecting");
  const retryRef = useRef(0);
  const notifiedBriefingsRef = useRef(new Set<string>());

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasOnline = false;
    retryRef.current = 0;

    // The list is filtered, while detail and Chat preview share one live key.
    // Immutable historical versions below that key must not be refetched.
    const refreshArtifacts = (ids: string[]) => {
      if (!ids.length) return;
      void queryClient.invalidateQueries({ queryKey: ["artifacts"] });
      for (const id of new Set(ids)) {
        void queryClient.invalidateQueries({ queryKey: ["artifact", id], exact: true });
      }
    };

    const handleFrame = (frame: WsFrame) => {
      if (frame.type === "ping") return;
      if (frame.type === "briefing.updated") {
        void queryClient.invalidateQueries({ queryKey: ["briefings"] });
        const briefingTag = `briefing:${frame.date}:${frame.period}`;
        if (frame.notify && canNotify() && !notifiedBriefingsRef.current.has(briefingTag)) {
          notifiedBriefingsRef.current.add(briefingTag);
          void queryClient
            .fetchQuery({
              queryKey: ["push"],
              queryFn: api.pushConfig,
              staleTime: 0,
              retry: false,
            })
            .then(async ({ preferences }) => {
              if (disposed) {
                notifiedBriefingsRef.current.delete(briefingTag);
                return;
              }
              const shown = await notifyBriefing(frame, preferences);
              if (!shown) notifiedBriefingsRef.current.delete(briefingTag);
            })
            .catch(() => {
              notifiedBriefingsRef.current.delete(briefingTag);
            });
        }
        return;
      }
      if (
        frame.type === "outbox.message" ||
        frame.type === "message.created" ||
        frame.type === "approval.created"
      ) {
        const message = frame.message;
        if (message.parts.some((part) => part.type === "memory_update")) {
          void queryClient.invalidateQueries({ queryKey: ["memories"] });
          void queryClient.invalidateQueries({ queryKey: ["memory"] });
        }
        refreshArtifacts(
          message.parts.flatMap((part) => (part.type === "artifact" ? [part.artifact_id] : [])),
        );
        if (message.notified) {
          if (canNotify() && notificationCategory(message)) {
            void queryClient
              .fetchQuery({
                queryKey: ["push"],
                queryFn: api.pushConfig,
                staleTime: 0,
                retry: false,
              })
              .then(({ preferences }) => {
                if (!disposed) return notifyMessage(message, preferences);
              })
              .catch(() => {});
          }
          queryClient.setQueryData<ChatHistoryResponse>(["chat"], (current) => {
            if (!current) return current;
            if (current.messages.some((item) => item.id === message.id)) return current;
            return { ...current, messages: [...current.messages, message] };
          });
        }
        if (message.target_channel.startsWith("task:")) {
          const taskId = message.target_channel.slice("task:".length);
          void queryClient.invalidateQueries({ queryKey: ["task", taskId] });
        }
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        return;
      }
      if (frame.type === "user_message.created") {
        queryClient.setQueryData<ChatHistoryResponse>(["chat"], (current) => {
          if (!current) return current;
          if (current.user_messages.some((item) => item.id === frame.message.id)) return current;
          return { ...current, user_messages: [...current.user_messages, frame.message] };
        });
        return;
      }
      if (frame.type === "approval.resolved") {
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        return;
      }
      if (frame.type === "task.status_update") {
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: ["task", frame.task_id] });
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        return;
      }
      if (frame.type === "artifact.published") {
        refreshArtifacts([frame.artifact.id]);
        if (frame.artifact.task_id) {
          void queryClient.invalidateQueries({ queryKey: ["task", frame.artifact.task_id] });
        }
        return;
      }
      if (frame.type === "machine.status_update") {
        void queryClient.invalidateQueries({ queryKey: ["settings", "machine"] });
        void queryClient.invalidateQueries({ queryKey: ["settings", "overview"] });
        return;
      }
      if (frame.type === "moments.updated") {
        void queryClient.invalidateQueries({ queryKey: ["stream"] });
        void queryClient.invalidateQueries({ queryKey: ["stream-threads"] });
        void queryClient.invalidateQueries({ queryKey: ["stream-tags"] });
        void queryClient.invalidateQueries({ queryKey: ["stream-thread"] });
        return;
      }
      if (frame.type === "dreaming.completed") {
        void queryClient.invalidateQueries({ queryKey: ["memories"] });
        void queryClient.invalidateQueries({ queryKey: ["memory"] });
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
      }
    };

    const connect = () => {
      if (disposed) return;
      setStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socket.onopen = () => {
        if (disposed) {
          socket?.close();
          return;
        }
        retryRef.current = 0;
        setStatus("online");
        if (wasOnline) {
          void queryClient.invalidateQueries();
        }
        wasOnline = true;
      };
      socket.onmessage = (event) => {
        if (disposed) return;
        try {
          const parsed = wsFrameSchema.safeParse(JSON.parse(String(event.data)));
          if (parsed.success) handleFrame(parsed.data);
        } catch {
          // Ignore malformed frames.
        }
      };
      socket.onclose = (event) => {
        if (disposed) return;
        setStatus("offline");
        if (event.code === 4001 || event.code === 4003) {
          void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
          return;
        }
        const delay = Math.min(1000 * 2 ** retryRef.current, 15_000);
        retryRef.current += 1;
        timer = setTimeout(connect, delay);
      };
      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      socket?.close();
    };
  }, [queryClient]);

  return <RealtimeContext.Provider value={{ status }}>{children}</RealtimeContext.Provider>;
};
