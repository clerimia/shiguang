import type { MemoryFile, MemoryRevision } from "@shiguang/shared";
import { useState } from "react";
import { Clock3, ChevronRight, History } from "lucide-react";
import { formatDateTime } from "@/lib/utils";
import { DiffView } from "@/components/DiffView";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui";

export function MemoryHistory({
  file,
  linkedRevision,
  onCloseDiff,
  formatContent,
}: {
  file: MemoryFile;
  linkedRevision?: MemoryRevision;
  onCloseDiff?: () => void;
  formatContent?: (value: string) => string;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selected, setSelected] = useState<MemoryRevision>();
  const revision = linkedRevision ?? selected;
  function closeDiff() {
    setSelected(undefined);
    onCloseDiff?.();
  }
  function body(value: string | null) {
    return value !== null && formatContent ? formatContent(value) : value;
  }
  if (!file.revisions.length) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="历史版本"
        onClick={() => setHistoryOpen(true)}
      >
        <History size={15} />
      </Button>
      <Modal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title="历史版本"
        footer={
          <Button variant="ghost" onClick={() => setHistoryOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="divide-y divide-border rounded-2xl bg-white shadow-soft">
          {file.revisions.map((revision) => (
            <button
              key={revision.id}
              type="button"
              className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-[13px] text-foreground transition-colors hover:bg-muted"
              onClick={() => {
                setHistoryOpen(false);
                setSelected(revision);
              }}
            >
              <span className="flex items-center gap-2">
                <Clock3 size={14} className="text-muted-foreground" />
                {formatDateTime(revision.created_at)}
              </span>
              <ChevronRight size={14} className="text-muted-foreground" />
            </button>
          ))}
        </div>
      </Modal>
      <Modal
        open={!!revision}
        onClose={closeDiff}
        title="版本变更"
        size="lg"
        footer={
          <Button variant="ghost" onClick={closeDiff}>
            关闭
          </Button>
        }
      >
        {revision && (
          <>
            <div className="mb-3 text-[11px] text-muted-foreground">
              {file.path} · {formatDateTime(revision.created_at)}
            </div>
            <DiffView prev={body(revision.prev_md)} next={body(revision.next_md)} />
          </>
        )}
      </Modal>
    </>
  );
}
export function MemoryConflict({
  open,
  onClose,
  onReload,
}: {
  open: boolean;
  onClose: () => void;
  onReload: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="文件已在别处更新"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            保留我的草稿
          </Button>
          <Button
            variant="brand"
            onClick={() => {
              onClose();
              onReload();
            }}
          >
            载入最新版本
          </Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-foreground">这次保存没有写入。</p>
    </Modal>
  );
}
