import type { Moment, Tag, ThreadDetail, ThreadSummary } from "@shiguang/shared/moments";
import { MomentDetailSheet } from "@/components/stream/MomentDetailSheet";
import { NewMomentSheet } from "@/components/stream/NewMomentSheet";
import { ShareMomentModal } from "@/components/stream/ShareMomentModal";
import { TagManageDialog } from "@/components/stream/TagManageDialog";
import { ThreadDrawer } from "@/components/stream/ThreadDrawer";
import { ConfirmDialog } from "@/components/ui";

export interface NewMomentSeed {
  threadId?: string;
  files?: File[];
  content?: string;
  links?: Array<{ url: string; title?: string }>;
}

export interface StreamShareTarget {
  entry?: Moment | null;
  thread?: ThreadDetail | null;
}

export interface StreamOverlaysProps {
  tags: Tag[];
  threads: ThreadSummary[];
  newSheetOpen: boolean;
  newSheetSeed: NewMomentSeed;
  onCloseNewSheet: () => void;
  onQueuedOffline: () => void;
  detailEntry: Moment | null;
  onCloseDetail: () => void;
  onHandoffMoment: (entry: Moment) => void;
  onShareMoment: (entry: Moment) => void;
  onOpenThread: (threadId: string) => void;
  onMomentDeleted: (id: string) => void;
  activeThreadId?: string;
  onCloseThread: () => void;
  onAppendToThread: (threadId: string) => void;
  onHandoffThread: (id: string, title: string) => void;
  onShareThread: (detail: ThreadDetail) => void;
  onOpenMomentFromThread: (entry: Moment) => void;
  shareTarget: StreamShareTarget | null;
  onCloseShare: () => void;
  tagManageOpen: boolean;
  onCloseTagManage: () => void;
  onTagDeleted: (name: string) => void;
  onTagRenamed: (from: string, to: string) => void;
  deleteTarget: Moment | null;
  deletePending: boolean;
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
}

export function StreamOverlays({
  tags,
  threads,
  newSheetOpen,
  newSheetSeed,
  onCloseNewSheet,
  onQueuedOffline,
  detailEntry,
  onCloseDetail,
  onHandoffMoment,
  onShareMoment,
  onOpenThread,
  onMomentDeleted,
  activeThreadId,
  onCloseThread,
  onAppendToThread,
  onHandoffThread,
  onShareThread,
  onOpenMomentFromThread,
  shareTarget,
  onCloseShare,
  tagManageOpen,
  onCloseTagManage,
  onTagDeleted,
  onTagRenamed,
  deleteTarget,
  deletePending,
  onCloseDelete,
  onConfirmDelete,
}: StreamOverlaysProps) {
  return (
    <>
      <NewMomentSheet
        open={newSheetOpen}
        onClose={onCloseNewSheet}
        availableTags={tags}
        threads={threads}
        defaultThreadId={newSheetSeed.threadId}
        initialFiles={newSheetSeed.files}
        initialContent={newSheetSeed.content}
        initialLinks={newSheetSeed.links}
        onQueuedOffline={onQueuedOffline}
      />

      <MomentDetailSheet
        entry={detailEntry}
        availableTags={tags}
        threads={threads}
        onClose={onCloseDetail}
        onHandoff={onHandoffMoment}
        onShare={onShareMoment}
        onOpenThread={onOpenThread}
        onDeleted={onMomentDeleted}
      />

      {activeThreadId && (
        <ThreadDrawer
          threadId={activeThreadId}
          onClose={onCloseThread}
          onAppend={onAppendToThread}
          onHandoffThread={(id, title) => onHandoffThread(id, title)}
          onShareThread={onShareThread}
          onOpenMoment={onOpenMomentFromThread}
        />
      )}

      <ShareMomentModal
        open={shareTarget !== null}
        entry={shareTarget?.entry ?? null}
        thread={shareTarget?.thread ?? null}
        onClose={onCloseShare}
      />

      <TagManageDialog
        open={tagManageOpen}
        tags={tags}
        onClose={onCloseTagManage}
        onTagDeleted={onTagDeleted}
        onTagRenamed={onTagRenamed}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={onCloseDelete}
        title="删除这条记录？"
        description="已带入对话的内容不受影响。"
        confirmLabel="确认删除"
        pending={deletePending}
        onConfirm={onConfirmDelete}
      >
        {deleteTarget?.content && (
          <p className="line-clamp-3 text-xs leading-5 text-muted-foreground">
            {deleteTarget.content}
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
