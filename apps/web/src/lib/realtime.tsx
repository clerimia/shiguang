import type { ChatHistoryResponse, WsFrame } from "@shiguang/shared";
import { notificationCategory, wsFrameSchema } from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { canNotify, notifyMessage } from "./notifications";

type RealtimeStatus = "connecting" | "online" | "offline";

const RealtimeContext = createContext<{ status: RealtimeStatus }>({ status: "connecting" });

export const useRealtime = () => useContext(RealtimeContext);

export const RealtimeProvider = ({
  careMemberId,
  viewMemberId,
  onCareDenied,
  children,
}: {
  careMemberId: string | null;
  viewMemberId: string;
  onCareDenied?: (memberId: string) => void;
  children: ReactNode;
}) => {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>("connecting");
  const retryRef = useRef(0);
  const onCareDeniedRef = useRef(onCareDenied);

  useEffect(() => {
    onCareDeniedRef.current = onCareDenied;
  }, [onCareDenied]);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasOnline = false;
    retryRef.current = 0;

    const handleFrame = (frame: WsFrame) => {
      if (frame.type === "ping") return;
      if (
        frame.type === "outbox.message" ||
        frame.type === "message.created" ||
        frame.type === "approval.created"
      ) {
        const message = frame.message;
        if (message.parts.some((part) => part.type === "memory_update")) {
          void queryClient.invalidateQueries({ queryKey: ["memories", viewMemberId] });
          void queryClient.invalidateQueries({ queryKey: ["memory", viewMemberId] });
        }
        if (message.notified) {
          if (canNotify(careMemberId) && notificationCategory(message)) {
            void queryClient
              .fetchQuery({
                queryKey: ["push", viewMemberId],
                queryFn: api.pushConfig,
                staleTime: 0,
                retry: false,
              })
              .then(({ preferences }) => {
                if (!disposed) return notifyMessage(message, preferences, careMemberId);
              })
              .catch(() => {});
          }
          queryClient.setQueryData<ChatHistoryResponse>(["chat", viewMemberId], (current) => {
            if (!current) return current;
            if (current.messages.some((item) => item.id === message.id)) return current;
            return { ...current, messages: [...current.messages, message] };
          });
        }
        if (message.target_channel.startsWith("task:")) {
          const taskId = message.target_channel.slice("task:".length);
          void queryClient.invalidateQueries({ queryKey: ["task", viewMemberId, taskId] });
        }
        if (message.target_channel.startsWith("setup:")) {
          const sessionId = message.target_channel.slice("setup:".length);
          void queryClient.invalidateQueries({
            queryKey: ["routine-setup", viewMemberId, sessionId],
          });
        }
        void queryClient.invalidateQueries({ queryKey: ["tasks", viewMemberId] });
        void queryClient.invalidateQueries({ queryKey: ["inspector", viewMemberId] });
        return;
      }
      if (frame.type === "task.status_update") {
        void queryClient.invalidateQueries({ queryKey: ["tasks", viewMemberId] });
        void queryClient.invalidateQueries({ queryKey: ["task", viewMemberId, frame.task_id] });
        void queryClient.invalidateQueries({ queryKey: ["chat", viewMemberId] });
        return;
      }
      if (frame.type === "dreaming.completed") {
        void queryClient.invalidateQueries({ queryKey: ["memories", viewMemberId] });
        void queryClient.invalidateQueries({ queryKey: ["memory", viewMemberId] });
        void queryClient.invalidateQueries({ queryKey: ["inspector", viewMemberId] });
        void queryClient.invalidateQueries({ queryKey: ["chat", viewMemberId] });
      }
    };

    const connect = () => {
      if (disposed) return;
      setStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      const suffix = careMemberId ? `?as_member=${encodeURIComponent(careMemberId)}` : "";
      socket = new WebSocket(`${protocol}://${window.location.host}/ws${suffix}`);
      socket.onopen = () => {
        if (disposed) {
          socket?.close();
          return;
        }
        retryRef.current = 0;
        setStatus("online");
        if (wasOnline) {
          void queryClient.invalidateQueries({
            predicate: (query) =>
              query.queryKey[1] === viewMemberId ||
              (query.queryKey[0] === "bootstrap" && query.queryKey[1] === (careMemberId ?? "self")),
          });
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
        if (event.code === 4003) {
          if (careMemberId) {
            onCareDeniedRef.current?.(careMemberId);
          } else {
            void queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] });
          }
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
  }, [queryClient, careMemberId, viewMemberId]);

  return <RealtimeContext.Provider value={{ status }}>{children}</RealtimeContext.Provider>;
};
