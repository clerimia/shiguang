import { momentsApi } from "@/features/moments";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

import { useToast } from "@/components/toast";

import { momentStreamStore, type PendingMoment } from "@/lib/moment-stream-store";

import { invalidateStreamQueries } from "@/lib/query-keys";

export function useOfflineSync() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [offlineItems, setOfflineItems] = useState<PendingMoment[]>([]);
  // 挂载及联网恢复时同步 IndexedDB 离线队列并补传。
  const reloadOffline = useCallback(async () => {
    const items = await momentStreamStore.listPending();
    setOfflineItems(items);
  }, []);

  const triggerFlush = useCallback(async () => {
    const result = await momentStreamStore.flush((input) => momentsApi.createMoment(input));
    await reloadOffline();
    if (result.flushed > 0) {
      await invalidateStreamQueries(queryClient);
      toast(`已同步 ${result.flushed} 条离线记录`, "success");
    }
  }, [queryClient, reloadOffline, toast]);

  useEffect(() => {
    void reloadOffline();
    void triggerFlush();
    const unsub = momentStreamStore.subscribe(() => {
      void reloadOffline();
    });
    const onOnline = () => {
      void triggerFlush();
    };
    window.addEventListener("online", onOnline);
    return () => {
      unsub();
      window.removeEventListener("online", onOnline);
    };
  }, [reloadOffline, triggerFlush]);
  return { offlineItems, reloadOffline, triggerFlush };
}
