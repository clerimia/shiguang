import type { StreamThreadSummary } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MoreVertical, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { formatShortMonthDay } from "@/lib/stream-helpers";

export function ThreadsListView({
  threads,
  query,
  loading,
  onOpenThread,
}: {
  threads: StreamThreadSummary[];
  query: string;
  loading: boolean;
  onOpenThread: (threadId: string) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [renameTarget, setRenameTarget] = useState<StreamThreadSummary | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<StreamThreadSummary | null>(null);

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = threads.filter(
    (item) =>
      !normalizedQuery ||
      item.title.toLowerCase().includes(normalizedQuery) ||
      item.latest_preview.toLowerCase().includes(normalizedQuery),
  );

  const create = useMutation({
    mutationFn: (title: string) => api.createStreamThread({ title }),
    onSuccess: async (created) => {
      setCreateOpen(false);
      setCreateTitle("");
      await queryClient.invalidateQueries({ queryKey: ["stream-threads"] });
      toast("已新建线索", "success");
      onOpenThread(created.id);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "创建失败", "error"),
  });

  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      api.updateStreamThread(id, { title }),
    onSuccess: async () => {
      setRenameTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream-threads"] }),
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast("已重命名", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "重命名失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteStreamThread(id),
    onSuccess: async () => {
      setDeleteTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream-threads"] }),
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast("线索已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner className="text-muted-foreground/50" />
      </div>
    );
  }

  return (
    <div className="space-y-2.5 pt-1">
      {filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16">
          <p className="text-sm text-muted-foreground">
            {normalizedQuery ? "没有匹配的线索" : "暂无线索"}
          </p>
          <Button variant="default" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} /> 新建线索
          </Button>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-end pb-1">
            <Button variant="ghost" size="xs" onClick={() => setCreateOpen(true)}>
              <Plus size={13} /> 新建线索
            </Button>
          </div>
          {filtered.map((thread) => (
            <article
              key={thread.id}
              onClick={() => onOpenThread(thread.id)}
              className="today-card group cursor-pointer rounded-[20px] px-4 py-3.5 transition-colors hover:bg-white/95"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-2.5 shrink-0 rounded-full bg-warm" aria-hidden="true" />
                  <span className="truncate text-[14px] font-medium text-heading">
                    {thread.title}
                  </span>
                </div>
                <div
                  className="flex shrink-0 items-center gap-1"
                  onClick={(event) => event.stopPropagation()}
                >
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {thread.entry_count} 条
                    {thread.latest_happened_at
                      ? ` · ${formatShortMonthDay(thread.latest_happened_at)}`
                      : ""}
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`线索操作：${thread.title}`}
                          className="reveal size-6 rounded-full text-muted-foreground hover:text-heading"
                        >
                          <MoreVertical size={13} />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        value="rename"
                        onSelect={() => {
                          setRenameTarget(thread);
                          setRenameTitle(thread.title);
                        }}
                      >
                        <Pencil /> 重命名
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        value="delete"
                        variant="destructive"
                        onSelect={() => setDeleteTarget(thread)}
                      >
                        <Trash2 /> 删除
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
              {thread.latest_preview && (
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {thread.latest_preview}
                </p>
              )}
            </article>
          ))}
        </>
      )}

      <Dialog open={createOpen} onOpenChange={(next) => !next && setCreateOpen(false)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>新建线索</DialogTitle>
          </DialogHeader>
          <Input
            value={createTitle}
            autoFocus
            maxLength={80}
            placeholder="线索名称"
            aria-label="线索名称"
            onChange={(event) => setCreateTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && createTitle.trim() && !create.isPending) {
                create.mutate(createTitle.trim());
              }
            }}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!createTitle.trim() || create.isPending}
              onClick={() => create.mutate(createTitle.trim())}
            >
              {create.isPending ? <Spinner className="size-3" /> : null} 创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={renameTarget !== null} onOpenChange={(next) => !next && setRenameTarget(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>重命名线索</DialogTitle>
          </DialogHeader>
          <Input
            value={renameTitle}
            autoFocus
            maxLength={80}
            aria-label="新线索名称"
            onChange={(event) => setRenameTitle(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                renameTarget &&
                renameTitle.trim() &&
                !rename.isPending
              ) {
                rename.mutate({ id: renameTarget.id, title: renameTitle.trim() });
              }
            }}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!renameTitle.trim() || rename.isPending}
              onClick={() => {
                if (renameTarget) rename.mutate({ id: renameTarget.id, title: renameTitle.trim() });
              }}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={`删除线索「${deleteTarget?.title ?? ""}」？`}
        description="仅解散线索，里面的记录会保留在时间轴中。"
        confirmLabel="确认删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
      />
    </div>
  );
}
