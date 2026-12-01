import type { ChatHistoryResponse, WsFrame } from "@shiguang/shared";
import { wsFrameSchema } from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

type RealtimeStatus = "connecting" | "online" | "offline";

const RealtimeContext = createContext<{ status: RealtimeStatus }>({ status: "connecting" });

export const useRealtime = () => useContext(RealtimeContext);

export const RealtimeProvider = ({ children }: { children: ReactNode }) => {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>("connecting");
  const retryRef = useRef(0);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasOnline = false;

    const handleFrame = (frame: WsFrame) => {
      if (frame.type === "ping") return;
      if (frame.type === "outbox.message") {
        const message = frame.message;
        if (message.notified) {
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
        if (message.target_channel.startsWith("setup:")) {
          const sessionId = message.target_channel.slice("setup:".length);
          void queryClient.invalidateQueries({ queryKey: ["routine-setup", sessionId] });
        }
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: ["inspector"] });
        return;
      }
      if (frame.type === "task.status_update") {
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: ["task", frame.task_id] });
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        return;
      }
      if (frame.type === "dreaming.completed") {
        void queryClient.invalidateQueries({ queryKey: ["memories"] });
        void queryClient.invalidateQueries({ queryKey: ["memory"] });
        void queryClient.invalidateQueries({ queryKey: ["inspector"] });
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
        if (wasOnline) void queryClient.invalidateQueries();
        wasOnline = true;
      };
      socket.onmessage = (event) => {
        try {
          const parsed = wsFrameSchema.safeParse(JSON.parse(String(event.data)));
          if (parsed.success) handleFrame(parsed.data);
        } catch {
          // Ignore malformed frames.
        }
      };
      socket.onclose = () => {
        if (disposed) return;
        setStatus("offline");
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
