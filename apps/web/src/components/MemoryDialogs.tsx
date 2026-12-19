import type { MemoryFile, MemoryRevision } from "@shiguang/shared";
import { useState } from "react";
import { Clock3, ChevronRight, History } from "lucide-react";
import { formatDateTime } from "@/lib/utils";
import { DiffView } from "./DiffView";
import { Button } from "./ui/button";
import { Modal } from "./ui";

export function MemoryHistory({ file }: { file: MemoryFile }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diffTarget, setDiffTarget] = useState<{
    path: string;
    revision: MemoryRevision;
  } | null>(null);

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
        {file && (
          <div className="divide-y divide-border rounded-2xl bg-white shadow-soft">
            {file.revisions.map((revision) => (
              <button
                key={revision.id}
                type="button"
                className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-[13px] text-foreground transition-colors hover:bg-muted"
                onClick={() => {
                  setHistoryOpen(false);
                  setDiffTarget({ path: file.path, revision });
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
        )}
      </Modal>
      <Modal
        open={diffTarget !== null}
        onClose={() => setDiffTarget(null)}
        title="版本变更"
        size="lg"
        footer={
          <Button variant="ghost" onClick={() => setDiffTarget(null)}>
            关闭
          </Button>
        }
      >
        {diffTarget && (
          <>
            <div className="mb-3 text-[11px] text-muted-foreground">
              {diffTarget.path} · {formatDateTime(diffTarget.revision.created_at)}
            </div>
            <DiffView prev={diffTarget.revision.prev_md} next={diffTarget.revision.next_md} />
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
