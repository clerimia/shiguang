import { memoriesApi } from "@/features/memories/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useEffect, useState } from "react";

import { type MemoryFile } from "@shiguang/shared";

import { useToast } from "@/components/toast";

import { ApiRequestError } from "@/lib/api";

import { queryKeys } from "@/lib/query-keys";

export function useMemoryEditor(path: string | null, navigateBackFromFile: () => void) {
  const [draft, setDraft] = useState<{ path: string; version: number; content: string } | null>(
    null,
  );
  const editing = draft?.path === path ? draft : null;
  const [deleteTarget, setDeleteTarget] = useState<MemoryFile | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const tree = useQuery({ queryKey: queryKeys.memories, queryFn: memoriesApi.memoryTree });
  const fileQuery = useQuery({
    queryKey: queryKeys.memory(path ?? ""),
    queryFn: () => memoriesApi.memoryFile(path!),
    enabled: Boolean(path),
  });
  const file = fileQuery.data?.path === path ? fileQuery.data : undefined;
  useEffect(() => {
    setDraft(null);
    setDeleteTarget(null);
    setConflictOpen(false);
  }, [path]);
  const save = useMutation({
    mutationFn: (edit: NonNullable<typeof draft>) =>
      memoriesApi.saveMemory(edit.path, edit.content, edit.version),
    onSuccess: async (result, edit) => {
      queryClient.setQueryData(queryKeys.memory(result.file.path), result.file);
      setDraft((current) => (current === edit ? null : current));
      await queryClient.invalidateQueries({ queryKey: queryKeys.memories });
      toast("记忆已保存", "success");
    },
    onError: async (error, edit) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        if (editing === edit) setConflictOpen(true);
        await queryClient.invalidateQueries({ queryKey: queryKeys.memory(edit.path) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.memories });
        return;
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });

  const remove = useMutation({
    mutationFn: (target: MemoryFile) =>
      memoriesApi.deleteMemory({ path: target.path, expected_version: target.version }),
    onSuccess: (_, target) => {
      setDeleteTarget(null);
      if (path === target.path) navigateBackFromFile();
      queryClient.removeQueries({ queryKey: queryKeys.memory(target.path) });
      toast("记忆文件已删除", "success");
    },
    onError: (error, target) => {
      setDeleteTarget(null);
      if (error instanceof ApiRequestError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.memory(target.path) });
        toast("文件已更新，未删除，请查看后重试", "error");
        return;
      }
      if (error instanceof ApiRequestError && error.status === 404) {
        if (path === target.path) navigateBackFromFile();
        queryClient.removeQueries({ queryKey: queryKeys.memory(target.path) });
      }
      toast(error.message, "error");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.memories }),
  });
  return {
    tree,
    fileQuery,
    file,
    editing,
    setDraft,
    deleteTarget,
    setDeleteTarget,
    conflictOpen,
    setConflictOpen,
    save,
    remove,
  };
}
