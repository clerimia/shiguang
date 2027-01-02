import { notificationsApi } from "@/features/notifications";
import type { NotificationPreferences } from "@shiguang/shared";
import { wsFrameSchema } from "@shiguang/shared";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { canNotify } from "./notifications";
import { queryKeys } from "./query-keys";
import { routeWsFrame } from "./ws-frame-router";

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
    retryRef.current = 0;

    const notify = (send: (preferences: NotificationPreferences) => Promise<boolean>) => {
      if (!canNotify()) return;
      void queryClient
        .fetchQuery({
          queryKey: queryKeys.push,
          queryFn: notificationsApi.pushConfig,
          staleTime: 0,
          retry: false,
        })
        .then(({ preferences }) => {
          if (!disposed) return send(preferences);
        })
        .catch(() => {});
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
          if (parsed.success) routeWsFrame(parsed.data, { queryClient, notify });
        } catch {
          // Ignore malformed frames.
        }
      };
      socket.onclose = (event) => {
        if (disposed) return;
        setStatus("offline");
        if (event.code === 4001 || event.code === 4003) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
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
