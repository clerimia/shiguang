import { queryKeys } from "@/lib/query-keys";
import { machinesApi } from "@/features/machines";
import type { BrowserHandoffPart } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";

import { cn } from "@/lib/utils";
import { MachineViewDialog } from "@/components/MachineViewDialog";
import { useToast } from "./toast";
import { Spinner } from "./ui";

const HANDOFF_STATUS: Record<
  BrowserHandoffPart["status"],
  { label: string; dot: string; text: string }
> = {
  waiting: { label: "等待接管", dot: "bg-warning", text: "text-warning" },
  released: { label: "已交还", dot: "bg-success", text: "text-success" },
  cancelled: { label: "已取消", dot: "bg-destructive", text: "text-destructive" },
  expired: { label: "已过期", dot: "bg-muted-foreground/50", text: "text-muted-foreground" },
};

export function BrowserHandoffView({ part }: { part: BrowserHandoffPart }) {
  const [viewOpen, setViewOpen] = useState(false);
  const releasingRef = useRef(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const statusMeta = HANDOFF_STATUS[part.status];
  const waiting = part.status === "waiting";
  const space = part.space_id === 2 ? "2" : "1";

  const release = useMutation({
    mutationFn: () => machinesApi.machineRelease(part.node_id, { handoff_id: part.handoff_id }),
    onSuccess: () => {
      toast("已交还控制权", "success");
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      if (part.task_id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.task(part.task_id) });
      }
    },
    onError: (error) => toast(error instanceof Error ? error.message : "交还失败", "error"),
    onSettled: () => {
      releasingRef.current = false;
    },
  });

  const handleRelease = () => {
    // Stop owner input view FIRST before issuing explicit release RPC.
    setViewOpen(false);
    if (releasingRef.current || release.isPending) return;
    releasingRef.current = true;
    release.mutate();
  };

  return (
    <div className="min-w-0 rounded-2xl bg-muted/65 px-3.5 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", statusMeta.dot)} />
        <span className="min-w-0 flex-1 truncate text-[14px] leading-5 font-medium text-heading">
          {part.node_name} · 空间 {part.space_id}
        </span>
        <span className={cn("shrink-0 text-[11px] leading-[14px] font-medium", statusMeta.text)}>
          {statusMeta.label}
        </span>
      </div>

      {waiting && (part.can_view || part.can_release) && (
        <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-2">
          {part.can_view && (
            <Button
              variant="secondary"
              size="sm"
              disabled={release.isPending}
              onClick={() => setViewOpen(true)}
            >
              观察
            </Button>
          )}
          {part.can_release && (
            <Button variant="brand" size="sm" disabled={release.isPending} onClick={handleRelease}>
              {release.isPending && <Spinner className="size-3.5" />}
              交还控制权
            </Button>
          )}
        </div>
      )}

      {viewOpen && waiting && part.can_view && (
        <MachineViewDialog
          id={part.node_id}
          label={part.node_name}
          kind="browser"
          space={space}
          onClose={() => setViewOpen(false)}
          onRelease={part.can_release ? handleRelease : undefined}
        />
      )}
    </div>
  );
}
