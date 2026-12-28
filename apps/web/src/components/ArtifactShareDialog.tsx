import type { ArtifactShareState, ArtifactType } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiRequestError } from "../lib/api";
import { useToast } from "./toast";
import { Modal, Spinner } from "./ui";

interface OneTimeShareLink {
  sharePath: string;
  version: number;
  bindingId: string;
}

export const ArtifactShareDialog = ({
  artifactId,
  title,
  version,
  artifactType,
  open,
  onOpenChange,
}: {
  artifactId: string;
  title: string;
  version: number;
  artifactType: ArtifactType;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [oneTimeLink, setOneTimeLink] = useState<OneTimeShareLink | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const queryKey = ["artifact-share", artifactId] as const;

  useEffect(() => {
    if (!open) {
      setOneTimeLink(null);
      setActionError(null);
      setCopied(false);
    }
  }, [open]);

  const shareQuery = useQuery({
    queryKey,
    queryFn: () => api.getArtifactShare(artifactId),
    enabled: open && Boolean(artifactId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const handleMutationError = (error: unknown) => {
    setActionError(
      error instanceof ApiRequestError && error.status === 409
        ? "分享状态已变化，请确认最新状态后再操作"
        : error instanceof Error
          ? error.message
          : "操作失败",
    );
    void shareQuery.refetch();
  };

  const createMutation = useMutation({
    retry: false,
    mutationFn: (expectedShareEpoch: number) =>
      api.createArtifactShare(artifactId, {
        version,
        expected_share_epoch: expectedShareEpoch,
      }),
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (res) => {
      const nextState: ArtifactShareState = {
        share_epoch: res.share_epoch,
        share: res.share,
      };
      queryClient.setQueryData(queryKey, nextState);
      setOneTimeLink({
        sharePath: res.share_path,
        version: res.share.version,
        bindingId: res.share.binding_id,
      });
      setCopied(false);
    },
    onError: handleMutationError,
  });

  const updateMutation = useMutation({
    retry: false,
    mutationFn: (bindingId: string) =>
      api.updateArtifactShare(artifactId, {
        version,
        binding_id: bindingId,
      }),
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (res) => {
      queryClient.setQueryData(queryKey, res);
      if (oneTimeLink && res.share) {
        setOneTimeLink({
          sharePath: oneTimeLink.sharePath,
          version: res.share.version,
          bindingId: res.share.binding_id,
        });
      }
      toast(`已更新至 v${version}`, "success");
    },
    onError: handleMutationError,
  });

  const revokeMutation = useMutation({
    retry: false,
    mutationFn: (bindingId: string) => api.deleteArtifactShare(artifactId, bindingId),
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (res) => {
      setOneTimeLink(null);
      setCopied(false);
      queryClient.setQueryData(queryKey, res);
      toast("已撤销公开", "success");
    },
    onError: handleMutationError,
  });

  const state = shareQuery.data;
  const activeShare = state?.share ?? null;
  const busy = createMutation.isPending || updateMutation.isPending || revokeMutation.isPending;
  const actionsDisabled = busy || !shareQuery.isSuccess || shareQuery.fetchStatus !== "idle";
  const fullOneTimeUrl =
    oneTimeLink && activeShare && oneTimeLink.bindingId === activeShare.binding_id
      ? `${window.location.origin}${oneTimeLink.sharePath}`
      : null;

  const copyShareUrl = async () => {
    if (!fullOneTimeUrl) return;
    try {
      await navigator.clipboard.writeText(fullOneTimeUrl);
      setCopied(true);
      toast("已复制公开链接", "success");
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onOpenChange(false);
      }}
      title="公开分享"
      size="sm"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          {state && !activeShare && (
            <Button
              variant="brand"
              disabled={actionsDisabled}
              onClick={() => createMutation.mutate(state.share_epoch)}
            >
              {createMutation.isPending ? <Spinner /> : null} 确认公开 v{version}
            </Button>
          )}
          {state && activeShare && activeShare.version !== version && (
            <Button
              variant="brand"
              disabled={actionsDisabled}
              onClick={() => updateMutation.mutate(activeShare.binding_id)}
            >
              {updateMutation.isPending ? <Spinner /> : null} 更新为 v{version}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4 text-[13px] leading-5 text-foreground">
        {shareQuery.isPending && (
          <div className="flex justify-center py-6">
            <Spinner className="text-muted-foreground/60" />
          </div>
        )}

        {shareQuery.isError && (
          <div className="space-y-3 py-2">
            <p className="text-destructive">
              {shareQuery.error instanceof Error ? shareQuery.error.message : "读取分享状态失败"}
            </p>
            <Button
              variant="secondary"
              size="sm"
              disabled={shareQuery.fetchStatus !== "idle"}
              onClick={() => void shareQuery.refetch()}
            >
              <RefreshCw size={13} /> 重试
            </Button>
          </div>
        )}

        {state && !activeShare && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-heading">{title}</span>
              <span className="shrink-0 font-mono text-[12px] text-muted-foreground tabular-nums">
                v{version}
              </span>
            </div>
            <ul className="space-y-1.5 text-[13px] text-foreground/85">
              <li className="flex items-center gap-2">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
                持链接者免登录访问 v{version}
              </li>
              <li className="flex items-center gap-2">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
                原件可被下载
              </li>
              {artifactType === "web" && (
                <li className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
                  HTML 内嵌源码可被保存
                </li>
              )}
            </ul>
          </div>
        )}

        {state && activeShare && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-success tabular-nums">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
                当前公开 v{activeShare.version}
              </span>
              <Button
                variant="outline"
                size="xs"
                disabled={actionsDisabled}
                className="text-destructive hover:bg-danger-soft hover:text-destructive"
                onClick={() => revokeMutation.mutate(activeShare.binding_id)}
              >
                {revokeMutation.isPending ? <Spinner className="size-3" /> : <Trash2 size={12} />}
                撤销公开
              </Button>
            </div>

            {fullOneTimeUrl ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={fullOneTimeUrl}
                    aria-label="一次性公开链接"
                    className="font-mono text-[12px]"
                  />
                  <Button variant="secondary" size="sm" onClick={() => void copyShareUrl()}>
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                    {copied ? "已复制" : "复制"}
                  </Button>
                </div>
                <p className="text-[12px] text-warning">链接仅显示一次；丢失后请撤销并重新分享</p>
              </div>
            ) : (
              <p className="text-[12px] text-muted-foreground">
                原链接仅在创建时显示一次；若已丢失，请撤销并重新分享
              </p>
            )}

            {activeShare.version !== version && (
              <ul className="space-y-1.5 pt-1 text-[13px] text-foreground/85">
                <li className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
                  同一链接将切换为 v{version}
                </li>
                <li className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
                  原件可被下载
                </li>
                {artifactType === "web" && (
                  <li className="flex items-center gap-2">
                    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
                    HTML 内嵌源码可被保存
                  </li>
                )}
              </ul>
            )}
          </div>
        )}

        {actionError && (
          <div className="flex items-center justify-between gap-2 text-[12px] text-destructive">
            <span>{actionError}</span>
            <Button
              variant="ghost"
              size="xs"
              disabled={shareQuery.isFetching}
              onClick={() => void shareQuery.refetch()}
            >
              刷新
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
};
