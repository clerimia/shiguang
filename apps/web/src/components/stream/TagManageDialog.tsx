import type { StreamTag } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { normalizeTagName, tagToneClass } from "@/lib/stream-helpers";
import { cn } from "@/lib/utils";

export function TagManageDialog({
  open,
  tags,
  onClose,
  onTagDeleted,
  onTagRenamed,
}: {
  open: boolean;
  tags: StreamTag[];
  onClose: () => void;
  onTagDeleted: (name: string) => void;
  onTagRenamed: (from: string, to: string) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<StreamTag | null>(null);

  const rename = useMutation({
    mutationFn: ({ tag, name }: { tag: StreamTag; name: string }) =>
      api.updateStreamTag(tag.id, { name }),
    onSuccess: async (updated, vars) => {
      setEditingId(null);
      onTagRenamed(vars.tag.name, updated.name);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream-tags"] }),
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast("标签已更新", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "重命名失败", "error"),
  });

  const remove = useMutation({
    mutationFn: (tag: StreamTag) => api.deleteStreamTag(tag.id),
    onSuccess: async (_res, tag) => {
      setDeleteTarget(null);
      onTagDeleted(tag.name);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["stream-tags"] }),
        queryClient.invalidateQueries({ queryKey: ["stream"] }),
        queryClient.invalidateQueries({ queryKey: ["stream-thread"] }),
      ]);
      toast("标签已删除", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "删除失败", "error"),
  });

  const submitRename = (tag: StreamTag) => {
    const clean = normalizeTagName(draftName);
    if (!clean || clean === tag.name) {
      setEditingId(null);
      return;
    }
    rename.mutate({ tag, name: clean });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>管理标签</DialogTitle>
          </DialogHeader>

          {tags.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">暂无标签</p>
          ) : (
            <div className="max-h-[55dvh] space-y-1.5 overflow-y-auto pr-1">
              {tags.map((tag) => {
                const isEditing = editingId === tag.id;
                return (
                  <div
                    key={tag.id}
                    className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2"
                  >
                    {isEditing ? (
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <Input
                          value={draftName}
                          autoFocus
                          maxLength={40}
                          aria-label="新标签名"
                          className="h-8 text-xs"
                          onChange={(event) => setDraftName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") submitRename(tag);
                            if (event.key === "Escape") setEditingId(null);
                          }}
                        />
                        <Button
                          variant="brand"
                          size="icon-xs"
                          aria-label="保存标签名"
                          disabled={rename.isPending}
                          onClick={() => submitRename(tag)}
                        >
                          {rename.isPending ? <Spinner className="size-3" /> : <Check size={13} />}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="取消重命名"
                          onClick={() => setEditingId(null)}
                        >
                          <X size={13} />
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "truncate rounded-full px-2.5 py-0.5 text-xs",
                              tagToneClass(tag.name),
                            )}
                          >
                            #{tag.name}
                          </span>
                          {tag.count !== undefined && (
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {tag.count}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`重命名 ${tag.name}`}
                            onClick={() => {
                              setEditingId(tag.id);
                              setDraftName(tag.name);
                            }}
                          >
                            <Pencil size={13} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`删除 ${tag.name}`}
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => setDeleteTarget(tag)}
                          >
                            <Trash2 size={13} />
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={`删除标签 #${deleteTarget?.name ?? ""}？`}
        description="仅移除标签关联，记录内容保留。"
        confirmLabel="确认删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget);
        }}
      />
    </>
  );
}
