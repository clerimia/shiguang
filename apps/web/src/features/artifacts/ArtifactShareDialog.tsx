import type { ArtifactRevision, ArtifactShareState } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { ApiRequestError } from "@/lib/api";
import { artifactShareQuery, changeArtifactShare } from "./queries";
import { useToast } from "@/components/toast";
import { Spinner } from "@/components/ui";

interface ArtifactShareDialogProps {
  revision: ArtifactRevision;
  onClose: () => void;
}

export const ArtifactShareDialog = ({ revision, onClose }: ArtifactShareDialogProps) => {
  const { artifact_id, title, version, type } = revision;
  const client = useQueryClient();
  const { toast } = useToast();
  const [link, setLink] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const query = artifactShareQuery(artifact_id);
  const status = useQuery(query);
  const change = useMutation({
    retry: false,
    gcTime: 0,
    networkMode: "always",
    mutationFn: async ({
      state,
      action,
    }: {
      state: ArtifactShareState;
      action: "publish" | "revoke";
    }) => {
      const result = await changeArtifactShare(revision, state, action);
      // The one-time URL must never enter either Query or Mutation caches.
      setLink("url" in result ? new URL(String(result.url), window.location.origin).href : null);
      return { share: result.share, share_epoch: result.share_epoch };
    },
    onSuccess: (next) => {
      client.setQueryData(query.queryKey, next);
      setRevoking(false);
    },
    onError: async () => {
      setRevoking(false);
      setLink(null);
      await status.refetch();
    },
  });
  const state = status.data;
  const share = state?.share;
  const sameVersion = share?.version === version;
  const unavailable = status.error instanceof ApiRequestError && status.error.status === 404;
  const conflict = change.error instanceof ApiRequestError && change.error.status === 409;
  const busy = status.isFetching || change.isPending;
  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      toast("已复制公开链接", "success");
    } catch {
      toast("请手动复制链接", "error");
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !change.isPending) onClose();
      }}
    >
      <DialogContent
        className="overflow-y-auto wrap-anywhere"
        initialFocus="content"
        showCloseButton={!change.isPending}
      >
        <DialogTitle className="pr-7">
          公开分享 · {title} v{version}
        </DialogTitle>
        {status.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{unavailable ? "公开分享暂不可用" : "无法读取分享状态"}</span>
            {!unavailable && (
              <Button variant="secondary" disabled={busy} onClick={() => void status.refetch()}>
                重试
              </Button>
            )}
          </div>
        ) : !state || busy ? (
          <div className="flex items-center gap-2">
            <Spinner />
            {change.isPending ? "正在处理" : "正在读取分享状态"}
          </div>
        ) : (
          <>
            {change.isError && (
              <p className="text-destructive" aria-live="polite">
                {conflict ? "分享状态已变更，请重新确认。" : "未收到确认，已重新查询分享状态。"}
              </p>
            )}
            {revoking && share ? (
              <>
                <p>撤销 v{share.version} 的公开链接？已保存的副本无法收回。</p>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setRevoking(false)}>
                    取消
                  </Button>
                  <Button
                    variant="destructive"
                    data-agent-confirm={`撤销 ${title} v${share.version} 的公开链接`}
                    onClick={() => change.mutate({ state, action: "revoke" })}
                  >
                    确认撤销
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <>
                {share && (
                  <p>
                    已公开 v{share.version}
                    {!sameVersion && `，确认后原链接将改为 v${version}`}
                  </p>
                )}
                {!sameVersion && (
                  <p>
                    任何持链接者都能查看 v{version} 的标题、类型、大小和完整内容，并下载原件。
                    {type === "web" && "HTML 内嵌源码也可保存。"}
                  </p>
                )}
                {link ? (
                  <div data-agent-hidden className="space-y-2">
                    <p>链接仅显示一次，请立即保存。</p>
                    <p className="font-mono text-xs break-all select-all">{link}</p>
                  </div>
                ) : (
                  share && <p>如已丢失链接，请先撤销，再重新分享。</p>
                )}
                <DialogFooter>
                  {share && (
                    <Button variant="ghost" onClick={() => setRevoking(true)}>
                      撤销分享
                    </Button>
                  )}
                  {link && (
                    <Button variant="brand" data-agent-hidden onClick={() => void copyLink()}>
                      复制公开链接
                    </Button>
                  )}
                  {!sameVersion && (
                    <Button
                      variant="brand"
                      data-agent-confirm={`向持链接者公开 ${title} v${version} 和可下载的原件`}
                      onClick={() => change.mutate({ state, action: "publish" })}
                    >
                      {share ? `确认更新至 v${version}` : `确认公开 v${version}`}
                    </Button>
                  )}
                </DialogFooter>
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
