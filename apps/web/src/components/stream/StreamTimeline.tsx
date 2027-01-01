import type { Moment, ThreadSummary } from "@shiguang/shared/moments";
import { useRef } from "react";
import { DateJumpRail } from "@/components/stream/DateJumpRail";
import { MomentCard } from "@/components/stream/MomentCard";
import { ThreadsListView } from "@/components/stream/ThreadsListView";
import { Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import type { PendingMoment } from "@/lib/moment-stream/offline-db";
import type { ActivePill } from "@/lib/moment-stream/stream-query";
import { cn } from "@/lib/utils";

export interface StreamDayGroup {
  key: string;
  label: string;
  items: Moment[];
}

export interface StreamTimelineProps {
  pill: ActivePill;
  threads: ThreadSummary[];
  deferredSearch: string;
  threadsLoading: boolean;
  onOpenThread: (threadId: string) => void;
  feedPending: boolean;
  feedHasNextPage: boolean;
  feedFetchingNextPage: boolean;
  onFetchNextPage: () => void;
  orderedEntryCount: number;
  hasAnyFilter: boolean;
  groups: StreamDayGroup[];
  offlineMap: Map<string, PendingMoment>;
  selectedSet: Set<string>;
  onOpenDetail: (entry: Moment) => void;
  onTagClick: (name: string) => void;
  onHandoff: (entry: Moment) => void;
  onShare: (entry: Moment) => void;
  onTogglePin: (entry: Moment) => void;
  onRequestSelect: (id: string) => void;
  onDelete: (entry: Moment) => void;
  onRetryOffline: () => void;
  onDiscardOffline: (clientEventId: string) => void;
}

export function StreamTimeline({
  pill,
  threads,
  deferredSearch,
  threadsLoading,
  onOpenThread,
  feedPending,
  feedHasNextPage,
  feedFetchingNextPage,
  onFetchNextPage,
  orderedEntryCount,
  hasAnyFilter,
  groups,
  offlineMap,
  selectedSet,
  onOpenDetail,
  onTagClick,
  onHandoff,
  onShare,
  onTogglePin,
  onRequestSelect,
  onDelete,
  onRetryOffline,
  onDiscardOffline,
}: StreamTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  return (
    <>
      <div
        ref={scrollRef}
        className="scroll-pad-island min-h-0 flex-1 overflow-y-auto px-3 pt-1 sm:px-4"
      >
        <div
          className={cn("single-col", groups.length >= 3 && pill.kind !== "threads" && "lg:pr-12")}
        >
          {pill.kind === "threads" ? (
            <ThreadsListView
              threads={threads}
              query={deferredSearch}
              loading={threadsLoading}
              onOpenThread={onOpenThread}
            />
          ) : (
            <>
              {feedPending && orderedEntryCount === 0 && (
                <div className="flex justify-center py-16">
                  <Spinner className="text-muted-foreground/50" />
                </div>
              )}

              {!feedPending && orderedEntryCount === 0 && (
                <p className="py-20 text-center text-sm text-muted-foreground">
                  {hasAnyFilter ? "没有匹配记录" : "暂无记录"}
                </p>
              )}

              <div>
                {groups.map((group, groupIdx) => {
                  const isLastGroup = groupIdx === groups.length - 1;
                  return (
                    <section key={group.key} data-stream-day={group.key}>
                      <div className="relative flex items-center gap-2.5 px-1 pt-2 pb-1.5">
                        {groupIdx > 0 && (
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-0 left-[5.25px] w-[1.5px] bg-warm/30"
                          />
                        )}
                        <span
                          className={cn(
                            "shrink-0 text-xs font-medium text-muted-foreground",
                            groupIdx > 0 && "pl-4",
                          )}
                        >
                          {group.label}
                        </span>
                        <span className="h-px flex-1 bg-border-strong/60" aria-hidden="true" />
                      </div>
                      <div>
                        {group.items.map((entry, idx) => {
                          const offlineItem = offlineMap.get(entry.id);
                          const isLastInFeed = isLastGroup && idx === group.items.length - 1;
                          return (
                            <MomentCard
                              key={entry.id}
                              entry={entry}
                              isLastInFeed={isLastInFeed}
                              isSelected={selectedSet.has(entry.id)}
                              isOffline={Boolean(offlineItem)}
                              offlineError={offlineItem?.error}
                              onOpenDetail={onOpenDetail}
                              onOpenThread={onOpenThread}
                              onTagClick={onTagClick}
                              onHandoff={onHandoff}
                              onShare={onShare}
                              onTogglePin={onTogglePin}
                              onRequestSelect={onRequestSelect}
                              onDelete={onDelete}
                              onRetryOffline={offlineItem ? onRetryOffline : undefined}
                              onDiscardOffline={
                                offlineItem
                                  ? () => onDiscardOffline(offlineItem.client_event_id)
                                  : undefined
                              }
                            />
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>

              {feedHasNextPage && (
                <div className="flex justify-center py-4">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={feedFetchingNextPage}
                    onClick={onFetchNextPage}
                  >
                    {feedFetchingNextPage ? <Spinner className="size-3.5" /> : null}
                    加载更早记录
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {pill.kind !== "threads" && (
        <DateJumpRail dayKeys={groups.map((g) => g.key)} scrollRef={scrollRef} />
      )}
    </>
  );
}
